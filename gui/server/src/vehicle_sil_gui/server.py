"""Thin HTTP transport, security middleware, declarative RouteSpec table, and GuiServer composition root.

Concurrency: everything runs on one event loop, so state changes only between awaits. Domain state, locks,
and background tasks live in `ConfigService`, `RunManager`, and `WsGateway` with exclusive ownership; this
module owns only HTTP security middleware, body framing, static asset serving, and route wiring.
"""

from __future__ import annotations

import asyncio
import logging
import secrets
from collections.abc import Callable
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal, TypeVar

from aiohttp import web
from pydantic import ValidationError

from . import client_files, control, timelines
from .can_codec import CanCodecService, MAX_CODEC_BODY, MAX_DECODE_BATCH_BODY
from .can_monitor import CanMonitorManager
from .can_trace import CAN_LIMITS, CanLimits, parse_can_decode_param
from .contracts.requests import PeerAttachRequest, PeerDefinitionsRequest, PeerPrepareRequest
from .contracts.responses import PeerDefinitionsResponse, PeerPrepareResponse
from .config_service import CHECK_TIMEOUT_S, MAX_BODY, MAX_TEXT_BODY, CheckRunner, ConfigService
from .contracts import (AppResponse, CanBucketsResponse, CanCodecDecodeBatchRequest,
                        CanCodecDecodeBatchResponse, CanCodecDecodeJ1939Request, CanCodecDecodeRawRequest,
                        CanCodecDecodeRequest, CanCodecDecodeResponse, CanCodecRegisterFileRequest,
                        CanCodecRegisterRequest, CanCodecRegisterResponse, CanCodecRegisterTextRequest,
                        CanCodecUnregisterRequest, CanCodecUnregisterResponse, CanCodecsListResponse,
                        CanExportCreateRequest, CanExportCreateResponse,
                        CanFramesQueryResponse, CanJ1939MessageDetailResponse, CanJ1939MessagesResponse,
                        CanLatestResponse, CanMonitorResponse, CanMonitorStartRequest, CanMonitorStopRequest,
                        CanRunSummaryResponse, CheckRequest, CheckResponse, ConfigGetResponse, ConfigSaveRequest,
                        ConfigSaveResponse, ConfigsResponse, ConnectionsRequest, ConnectionsResponse,
                        DashboardResponse, DescribeRequest, DescribeResponse,
                        PeerStartRequest, PeerStartResponse, PeerStopRequest, PeerStopResponse,
                        PrepareRequest, PrepareResponse, RUN_FIELDS, RecordingResponse, RunRequest, RunResponse,
                        RunSnapshotResponse, ScenarioSaveRequest, ScenarioSaveResponse,
                        ScenariosResponse, SessionResponse, StepAndReadRequest, StepAndReadResponse,
                        StopSessionRequest, StopSessionResponse,
                        TimeCommandAck, TimeCommandRequest, WriteRequest, WriteResponse,
                        error_payload, format_validation_error, model_allowed_fields, parse_json_object,
                        validate_model_defer_file)
from .contracts.direct import (DirectList, DirectPreparation, DirectSelection, DirectStarted, DirectStatus,
                               DirectStopRequest, DirectStopResponse)
from .direct_catalog import DirectCatalog, Registration
from .hub import encode
from .refusal import Refused
from .run_manager import Limits, RunManager, SILENT_AFTER_S, VariableLimits
from .static import MAX_FILE_BYTES, NOT_BUILT, StaticFiles, TooLarge
from .step_coordinator import step_error_detail
from .timelines import PAGE_FILES, read_page_file
from .ws_gateway import WsGateway, same_secret

if TYPE_CHECKING:
    from .direct_xl import DirectXlOwner
    from .launcher import Launcher
    from .runtime import LauncherRuntime
    from .source import Source

CSP = "; ".join([
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",  # Angular puts component styles in <style>
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'none'",
    "frame-ancestors 'none'",
])
COMMON_HEADERS = {
    "Content-Security-Policy": CSP,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Cross-Origin-Resource-Policy": "same-origin",
}

log = logging.getLogger("vehicle_sil_gui")
T = TypeVar("T")


def error(status: int, code: str, message: str, detail: object = None) -> web.Response:
    return web.json_response(error_payload(code, message, detail), status=status)


def page_load(request: web.Request) -> bool:
    """Whether the browser loads a page (navigation), not a fetch or script: only then is a SPA route answered with
    index.html."""
    mode = request.headers.get("Sec-Fetch-Mode")
    if mode is not None:
        return mode == "navigate"
    return "text/html" in request.headers.get("Accept", "")


@dataclass(frozen=True)
class RouteSpec:
    """Declarative specification for one `/api/*` HTTP endpoint (shared by router wiring and offline OpenAPI)."""
    method: Literal["GET", "POST"]
    path: str
    handler: str
    operation_id: str
    summary: str
    tags: tuple[str, ...] = ()
    request_model: Any = None
    response_model: Any = None
    query_params: tuple[str, ...] = ()
    optional_query_params: tuple[str, ...] = ()
    path_params: tuple[str, ...] = ()
    max_body: int = MAX_BODY
    request_body_required: bool = True
    error_statuses: tuple[int, ...] = ()
    response_media_type: str = "application/json"
    description: str = ""


API_ROUTES: tuple[RouteSpec, ...] = (
    RouteSpec("GET", "/api/direct/candidates", "get_direct_candidates", "listDirectCandidates",
              "List approved peer versions without executing them",
              tags=("direct",), response_model=DirectList, error_statuses=(401, 403, 503)),
    RouteSpec("POST", "/api/direct/prepare", "post_direct_prepare", "prepareDirect",
              "Describe the explicitly selected diagnostic and list pinned XL channels",
              tags=("direct",), request_model=DirectSelection, response_model=DirectPreparation,
              error_statuses=(400, 401, 403, 409, 413, 415, 502, 503, 504)),
    RouteSpec("POST", "/api/direct/start", "post_direct_start", "startDirect",
              "Consume one prepared channel selection and start a supervised diagnostic",
              tags=("direct",), request_model=DirectSelection, response_model=DirectStarted,
              error_statuses=(400, 401, 403, 409, 413, 415, 502, 503, 504)),
    RouteSpec("GET", "/api/direct", "get_direct", "listDirect",
              "List direct diagnostics, including starting, stopping and unreaped children",
              tags=("direct",), response_model=DirectStatus, error_statuses=(401, 403)),
    RouteSpec("POST", "/api/direct/stop-all", "post_direct_stop", "stopAllDirect",
              "Stop exactly the displayed direct diagnostics on this instance",
              tags=("direct",), request_model=DirectStopRequest, response_model=DirectStopResponse,
              error_statuses=(400, 401, 403, 409, 413, 415, 503)),
    RouteSpec("GET", "/api/app", "get_app", "getApp",
              "Get GUI server capabilities, launcher status, and limits",
              tags=("server",), response_model=AppResponse, error_statuses=(401, 403)),
    RouteSpec("GET", "/api/configs", "get_configs", "listConfigs",
              "List simulation configuration files under --root",
              tags=("configs",), response_model=ConfigsResponse, error_statuses=(401, 403)),
    RouteSpec("GET", "/api/config", "get_config", "getConfig",
              "Read the UTF-8 text and SHA-256 stamp of a configuration file",
              tags=("configs",), query_params=("file",), response_model=ConfigGetResponse,
              error_statuses=(400, 401, 403, 404, 413, 422)),
    RouteSpec("POST", "/api/config", "post_config", "saveConfig",
              "Check and atomically save a configuration file",
              tags=("configs",), request_model=ConfigSaveRequest, response_model=ConfigSaveResponse,
              max_body=MAX_TEXT_BODY,
              error_statuses=(400, 401, 403, 404, 409, 413, 415, 422, 500, 502, 503, 504)),
    RouteSpec("POST", "/api/check", "post_check", "checkConfig",
              "Validate a saved configuration file or unsaved configuration text",
              tags=("configs",), request_model=CheckRequest, response_model=CheckResponse, max_body=MAX_TEXT_BODY,
              error_statuses=(400, 401, 403, 404, 409, 413, 415, 422, 500, 502, 503, 504)),
    RouteSpec("POST", "/api/describe", "post_describe", "describeConfig",
              "Refresh cached ECU --describe metadata for a configuration file",
              tags=("configs",), request_model=DescribeRequest, response_model=DescribeResponse,
              error_statuses=(400, 401, 403, 404, 413, 415, 422, 500, 502, 503, 504)),
    RouteSpec("POST", "/api/connections", "post_connections", "listConnections",
              "List usable external bridge connection targets for a network",
              tags=("configs",), request_model=ConnectionsRequest, response_model=ConnectionsResponse,
              error_statuses=(400, 401, 403, 404, 413, 415, 502, 503, 504)),
    RouteSpec("POST", "/api/prepare", "post_prepare", "prepareRun",
              "Warm up the persistent runtime for a configuration when eligible",
              tags=("runs",), request_model=PrepareRequest, response_model=PrepareResponse,
              error_statuses=(400, 401, 403, 404, 409, 413, 415, 502, 503, 504),
              description=(
                  "Inspects the configuration and warms up the persistent `serve` runtime when eligible. "
                  "Returns HTTP 200 `{instance}` once preparation finishes; runtime status transitions are broadcast "
                  "on `/ws` as `runtime` messages."
              )),
    RouteSpec("POST", "/api/run", "post_run", "startRun",
              "Check and start a simulation run",
              tags=("runs",), request_model=RunRequest, response_model=RunResponse,
              error_statuses=(400, 401, 403, 404, 409, 413, 415, 422, 500, 502, 503, 504),
              description=(
                  "Checks the configuration and starts a simulation run. Optional `if_current` (`{instance, run_id}`, "
                  "`run_id: null` only before any run has registered, or the latest registered `run_id` afterwards) "
                  "guards startup synchronously against server restarts or concurrent/intervening runs (`409 session-changed` "
                  "on mismatch, `409 already-running` while active/stopping, `409 starting` while another start is in "
                  "flight) without affecting the launcher request file or `session.intent`. Optional `peer` (and "
                  "optional `initial_inputs` mapping variable names to `bool`, signed 64-bit `int`, or finite `float`, "
                  "requiring `peer`) starts only that initial participant on a persistent `serve` resident (refused "
                  "with `409 launcher-unsupported` and `detail.mutated: false` if single-run `serve --once` fallback "
                  "is required) without entering the launcher request file. Optional `expect_xl` maps each Vector XL "
                  "network in `connect` to its explicitly selected `[hw_type, hw_index, serial, hw_channel]` uint32 "
                  "4-tuple (required for every Vector XL run; missing, extra, stale, mismatched, or ambiguous pins, or "
                  "assigning the same XL selector (kind and number) to multiple networks, are refused before "
                  "reservation or dispatch with `409 selection-stale` and `detail.mutated: false`; distinct selectors "
                  "resolving to the same 4-tuple or already-reserved channels are refused with `409 channel-in-use` "
                  "and `detail.mutated: false` without reservation or dispatch; if the target launcher lacks "
                  "`expect-xl-v1`, the run is refused with `409 launcher-unsupported` and `detail.mutated: false` "
                  "without mutation; and `expect_xl` is omitted from `session.intent`). HTTP 200 returns "
                  "`{instance, run_id}` as soon as the run is handed off; lifecycle, logs, variables, and the final "
                  "result arrive asynchronously on `/ws` (see `schemas/ws-server.schema.json`)."
              )),
    RouteSpec("POST", "/api/stop-session", "post_stop_session", "stopSession",
              "Request a graceful or forced stop of an identified run",
              tags=("runs",), request_model=StopSessionRequest, response_model=StopSessionResponse,
              error_statuses=(400, 401, 403, 409, 413, 415),
              description=(
                  "Requests a graceful (`force: false`, default) or forced (`force: true`) stop of the identified run. "
                  "Requires both `run_id` and `instance` (mismatches return `409 session-changed`). Idempotent: returns "
                  "HTTP 200 `{instance, run_id}` even when the targeted run has already ended."
              )),
    RouteSpec("POST", "/api/time", "post_time", "sendTimeCommand",
              "Send a time command to the running simulation",
              tags=("control",), request_model=TimeCommandRequest, response_model=TimeCommandAck,
              error_statuses=(400, 401, 403, 409, 413, 415, 503, 504),
              description=(
                  "Validates the command and writes one NDJSON line to the launcher's standard input. "
                  "`step` and `run_until` accept optional `if_time_epoch` (non-negative integer CAS guard). "
                  "By default (`wait` omitted or `false`), HTTP 200 `{run_id, command}` acknowledges forwarding only "
                  "and the launcher's decision arrives asynchronously on `/ws` (`event.event == \"command\"`; see "
                  "`schemas/ws-command-event.schema.json`). When `wait: true` (with optional `wait_timeout_ms`, "
                  "1..60000 ms, default 5000 ms), the server assigns an internal monotonic wire `id`, pre-registers a "
                  "one-shot waiter before writing stdin, only unsettles variables on accepted advancing commands, and "
                  "returns HTTP 200 `{run_id, command, decision}` carrying Runner's authoritative verdict "
                  "(`decision.accepted`, `reason`, `message`, `ms`, `at_ms`, `time_epoch`). Ambiguous post-send "
                  "failures (`504 command-timeout`, `503 shutting-down`, or post-send `409 not-running`) carry "
                  "`detail: {mutated: true, id, command, reason}`.\n\n"
                  "Targeting: Requires both `instance` and `run_id` (missing or empty fields return "
                  "`400 invalid-field`; mismatches return `409 session-changed`; targeting an ended run returns "
                  "`409 not-running`; conflicting advancing commands during an active `step-and-read` return "
                  "`409 step-in-progress` with `detail.mutated: false`)."
              )),
    RouteSpec("POST", "/api/write", "post_write", "writeVariables",
              "Write ECU variables in the running simulation",
              tags=("control",), request_model=WriteRequest, response_model=WriteResponse,
              error_statuses=(400, 401, 403, 409, 413, 415, 502, 503, 504),
              description=(
                  "Requires both `instance` and `run_id` (missing or empty fields return `400 invalid-field`; "
                  "mismatches return `409 session-changed`; targeting an ended run returns `409 not-running`). "
                  "Validates variable names, writability, and value bounds against the active run's schema, registers "
                  "the write with the launcher Control Server in arrival order, and waits until every target ECU has "
                  "left `sent` (`WAIT_FOR_QUEUED`, queued or immediately settled). HTTP 200 "
                  "`{run_id, operation, all_queued, operation_record?}` reports `all_queued: true` when every target "
                  "is known to be queued or applied and includes the retained `OperationRecord` (per-ECU states, "
                  "reasons, `applied_writes`, `failed_write`) when still present in bounded operation history; "
                  "the execution outcome arrives on `/ws` as `operation` messages. If the RPC fails or times out "
                  "after `operation` is assigned, `502 write-failed` / `504 write-timeout` carries "
                  "`detail: {operation, state: \"sent\"}`."
              )),
    RouteSpec("GET", "/api/session", "get_session", "getSession",
              "Get the current run summary, server availability, and runtime status",
              tags=("runs",), response_model=SessionResponse, error_statuses=(401, 403)),
    RouteSpec("GET", "/api/runs/{run_id}/snapshot", "get_run_snapshot", "getRunSnapshot",
              "Get authoritative paused or retained-ended variable snapshot for a run",
              tags=("runs",), path_params=("run_id",),
              optional_query_params=("instance", "peer"),
              response_model=RunSnapshotResponse,
              error_statuses=(400, 401, 403, 404, 409, 502, 503, 504),
              description=(
                  "Returns the authoritative variable snapshot for a paused active run (projected directly from "
                  "Control Server `GetSnapshot`) or from the frozen final snapshot of the most recently ended run "
                  "without gRPC calls. Rejects running runs with `409 not-paused`, mid-read time/epoch/schema "
                  "transitions with `409 snapshot-inconsistent`, ended runs without a captured final snapshot with "
                  "`409 snapshot-unavailable`, Control Server RPC or availability projection failures with "
                  "`502 snapshot-failed` or `504 snapshot-timeout`, invalid/unknown query keys or empty `peer` with "
                  "`400 invalid-field`, mismatched `instance` with `409 session-changed`, unknown `run_id` with "
                  "`404 not-found`, and unready variables with `409 variables-not-ready`. Unknown `peer` names "
                  "return `status: \"missing\"` with empty variables (issuing zero gRPC calls when all requested "
                  "peers are unknown)."
              )),
    RouteSpec("POST", "/api/runs/{run_id}/step-and-read", "post_step_and_read", "stepAndRead",
              "Write variables, advance virtual time with time_epoch CAS, settle snapshot, and reconcile writes",
              tags=("runs",), path_params=("run_id",),
              request_model=StepAndReadRequest,
              response_model=StepAndReadResponse,
              error_statuses=(400, 401, 403, 404, 409, 413, 415, 502, 503, 504),
              description=(
                  "Single-round-trip coordinated step: optionally submits writes (recording them for "
                  "`GET /api/recording`), advances virtual time via `step` or `run_until` guarded by `if_time_epoch`, "
                  "waits for target pause, settles requested variable readings (`read` accepts `\"<peer>.<variable>\"` "
                  "strings or `{peer, name}` `VariableRefInput` objects; unknown references return `status: \"missing\"` "
                  "with zero snapshot RPCs when all requested reads are unknown), and reconciles write outcomes. "
                  "Uses a non-queued single active slot rejecting conflicting mutations with `409 step-in-progress` "
                  "(`detail.mutated: false`). All structured `4xx`/`5xx` handler errors include "
                  "`StepAndReadErrorDetail` with mandatory `mutated`."
              )),
    RouteSpec("POST", "/api/runs/{run_id}/peers/definitions", "post_run_peer_definitions", "definitionsRunPeer",
              "List selectable peer files and saved origins on a supported run without executing them",
              tags=("control",), path_params=("run_id",),
              request_model=PeerDefinitionsRequest, response_model=PeerDefinitionsResponse,
              error_statuses=(400, 401, 403, 404, 409, 413, 415, 502, 503, 504)),
    RouteSpec("POST", "/api/runs/{run_id}/peers/prepare", "post_run_peer_prepare", "prepareRunPeer",
              "Describe the selected peer without joining or reserving a bus",
              tags=("control",), path_params=("run_id",),
              request_model=PeerPrepareRequest, response_model=PeerPrepareResponse,
              error_statuses=(400, 401, 403, 404, 409, 413, 415, 502, 503, 504)),
    RouteSpec("POST", "/api/runs/{run_id}/peers/attach", "post_run_peer_attach", "attachRunPeer",
              "Start one prepared diagnostic with an explicit bus for each port",
              tags=("control",), path_params=("run_id",),
              request_model=PeerAttachRequest, response_model=PeerStartResponse,
              error_statuses=(400, 401, 403, 404, 409, 413, 415, 502, 503, 504)),
    RouteSpec("POST", "/api/runs/{run_id}/peers/start", "post_run_peer_start", "startRunPeer",
              "Start or restart an individual participant in the running simulation",
              tags=("control",), path_params=("run_id",),
              request_model=PeerStartRequest, response_model=PeerStartResponse,
              error_statuses=(400, 401, 403, 404, 409, 413, 415, 502, 503, 504),
              description=(
                  "Starts or restarts one named participant in the running simulation via Control Server `StartPeer` "
                  "(requiring `peer-control-v1`; never auto-retried). Follows common admission order without "
                  "stop-state generation tokens or speculative state mutation. Resolves initial inputs once from "
                  "optional `keep_inputs` (`\"all\"` or list of variable names from retained GUI `kept_inputs`), "
                  "excluding `reset_inputs`, and overlaying explicit `initial_inputs` (overlapping `reset_inputs` vs "
                  "`initial_inputs` or explicit list `keep_inputs` is rejected with `400 invalid-field`). String "
                  "enum values are converted only when unambiguously present in live peer enum metadata. Refused "
                  "during an active scenario before handover (`409 scenario-running`) or active `step-and-read` "
                  "(`409 step-in-progress`) with `detail.mutated: false`; ambiguous timeouts/cancellations/failures "
                  "return `detail.mutated: true` without automatic resend."
              )),
    RouteSpec("POST", "/api/runs/{run_id}/peers/stop", "post_run_peer_stop", "stopRunPeer",
              "Stop an individual participant pinned by incarnation and connection ID",
              tags=("control",), path_params=("run_id",),
              request_model=PeerStopRequest, response_model=PeerStopResponse,
              error_statuses=(400, 401, 403, 404, 409, 413, 415, 502, 503, 504),
              description=(
                  "Stops one participant pinned by exact `target: {peer, incarnation, connection_id}` via Control "
                  "Server `StopPeer` (requiring `peer-control-v1`; never auto-retried). Never mutates `kept_inputs` "
                  "or `Recording`. Stale targets against an active generation are rejected with `409 "
                  "connection-mismatch`, already-stopped managed ECUs with `409 unknown-participant`, and "
                  "still-tracked intake-exited or non-Running children with `409 target-not-running` "
                  "(`detail.mutated: false`); refused during an active scenario before handover (`409 "
                  "scenario-running`, while global `POST /api/stop-session` remains available) or active "
                  "`step-and-read` (`409 step-in-progress`). Ambiguous timeouts/cancellations/handovers/failures "
                  "(`handed-over`, etc.) return `detail.mutated: true` without automatic resend."
              )),
    RouteSpec("GET", "/api/dashboard", "get_dashboard", "getDashboard",
              "Read the dashboard layout for a configuration file",
              tags=("configs",), query_params=("file",), response_model=DashboardResponse,
              error_statuses=(400, 401, 403, 404, 422)),
    RouteSpec("GET", "/api/scenarios", "get_scenarios", "listScenarios",
              "List scenario files next to a configuration file",
              tags=("configs",), query_params=("file",), response_model=ScenariosResponse,
              error_statuses=(400, 401, 403, 404, 422)),
    RouteSpec("POST", "/api/scenario", "post_scenario", "saveScenario",
              "Validate and atomically save a scenario YAML file under scenarios/",
              tags=("configs",), request_model=ScenarioSaveRequest, response_model=ScenarioSaveResponse,
              max_body=MAX_TEXT_BODY,
              error_statuses=(400, 401, 403, 409, 413, 415, 422, 500, 502, 503, 504),
              description=(
                  "Validates a format-2 scenario YAML document and atomically saves it under "
                  "`scenarios/<relative>.yaml` inside `--root`. Enforces `--no-save` (`403 save-disabled`), "
                  "strict `ConfigRoot` confinement rejecting `..`, absolute paths, and symlink escapes, "
                  "`409 already-exists` unless `overwrite: true`, and pre-save YAML/scenario validation "
                  "(`422 invalid-scenario`)."
              )),
    RouteSpec("GET", "/api/recording", "get_recording", "getRecording",
              "Export applied variable writes of the current run as scenario YAML",
              tags=("artifacts",), response_model=RecordingResponse, error_statuses=(400, 401, 403, 422)),
    RouteSpec("GET", "/api/timeline/{run_id}", "get_timeline", "getTimeline",
              "Read the recorded timeline JSON file of a completed scenario run",
              tags=("artifacts",), path_params=("run_id",), response_model=None,
              error_statuses=(401, 403, 404),
              description=(
                  "Streams the recorded scenario timeline JSON file for a completed scenario run (`schema/timeline.schema.json`)."
              )),
    RouteSpec("GET", "/api/runs/{run_id}/can/summary", "get_run_can_summary", "getRunCanSummary",
              "Get CAN recording retention summary and per-network drop counts for a run",
              tags=("artifacts",), path_params=("run_id",), response_model=CanRunSummaryResponse,
              error_statuses=(400, 401, 403, 404, 500)),
    RouteSpec("GET", "/api/runs/{run_id}/can/frames", "get_run_can_frames", "queryRunCanFrames",
              "Query filtered, cursor-paged CAN frames for a live or completed run",
              tags=("artifacts",), path_params=("run_id",),
              optional_query_params=(
                  "network", "can_id", "can_id_prefix", "extended", "rtr", "fd", "pgn", "sa", "da", "da_kind",
                  "from_ns", "from_ms", "to_ns", "to_ms", "direction", "after_seq", "before_seq",
                  "limit", "scan_limit_chunks", "decode",
              ),
              response_model=CanFramesQueryResponse,
              error_statuses=(400, 401, 403, 404, 500)),
    RouteSpec("GET", "/api/runs/{run_id}/can/buckets", "get_run_can_buckets", "getRunCanBuckets",
              "Aggregate CAN frame counts into time buckets for a live or completed run",
              tags=("artifacts",), path_params=("run_id",),
              optional_query_params=(
                  "network", "can_id", "can_id_prefix", "extended", "rtr", "fd", "pgn", "sa", "da", "da_kind",
                  "from_ns", "from_ms", "to_ns", "to_ms", "bucket_count", "scan_limit_chunks", "after_seq",
              ),
              response_model=CanBucketsResponse,
              error_statuses=(400, 401, 403, 404, 500)),
    RouteSpec("GET", "/api/runs/{run_id}/can/latest", "get_run_can_latest", "getRunCanLatest",
              "Get per-(network, extended, id) latest CAN frame summary across a run's retained recording",
              tags=("artifacts",), path_params=("run_id",),
              optional_query_params=("max_keys", "decode"),
              response_model=CanLatestResponse,
              error_statuses=(400, 401, 403, 404, 500)),
    RouteSpec("GET", "/api/runs/{run_id}/can/j1939/messages", "get_run_can_j1939_messages", "queryRunCanJ1939Messages",
              "Query reconstructed 1-message=1-row J1939 messages for a live or completed run",
              tags=("artifacts",), path_params=("run_id",),
              optional_query_params=(
                  "network", "pgn", "pgn_prefix", "sa", "da", "da_kind", "transport", "status",
                  "from_ns", "from_ms", "to_ns", "to_ms", "direction",
                  "after_at_ns", "after_seq", "before_at_ns", "before_seq",
                  "limit", "scan_limit_chunks", "decode",
              ),
              response_model=CanJ1939MessagesResponse,
              error_statuses=(400, 401, 403, 404, 500, 503)),
    RouteSpec("GET", "/api/runs/{run_id}/can/j1939/messages/{seq}", "get_run_can_j1939_message_detail",
              "getRunCanJ1939MessageDetail",
              "Get full reconstructed J1939 message and chronological constituent raw CAN frames",
              tags=("artifacts",), path_params=("run_id", "seq"),
              response_model=CanJ1939MessageDetailResponse,
              error_statuses=(400, 401, 403, 404, 500, 503)),
    RouteSpec("POST", "/api/runs/{run_id}/can/exports", "post_run_can_exports", "createRunCanExport",
              "Export a completed run's saved .canlog recording to a staged Vector ASC file with report",
              tags=("artifacts",), path_params=("run_id",),
              request_model=CanExportCreateRequest, request_body_required=False,
              response_model=CanExportCreateResponse,
              error_statuses=(400, 401, 403, 404, 409, 413, 415, 422, 500, 503),
              description=(
                  "Exports raw CAN wire frames from a completed run's ownership-verified `.canlog` sidecar into a "
                  "bounded temporary Vector ASC (`.asc`) file and returns an authoritative count, source-gap, and "
                  "conversion-loss report (strictly omitting host filesystem paths) plus download paths. "
                  "Rejects active runs with `409 run-active`, inline/non-`.canlog` runs with `400 unsupported`, "
                  "and unrepresentable frames under `on_unsupported: \"error\"` with `422 export-format-error` "
                  "without leaving any partial file."
              )),
    RouteSpec("GET", "/api/runs/{run_id}/can/exports/{export_id}", "get_run_can_export", "downloadRunCanExport",
              "Download a staged Vector ASC export file with bearer authentication",
              tags=("artifacts",), path_params=("run_id", "export_id"),
              response_model=None, response_media_type="text/plain",
              error_statuses=(401, 403, 404),
              description=(
                  "Streams a previously created Vector ASC export file with exact `Content-Length`, "
                  "`Content-Disposition: attachment`, `Cache-Control: no-store`, and `X-Content-Type-Options: nosniff`."
              )),
    RouteSpec("GET", "/api/can-monitor", "get_can_monitor", "getCanMonitor",
              "Get the current or last standalone external CAN monitor status and CAN summary",
              tags=("can",), response_model=CanMonitorResponse, error_statuses=(401, 403)),
    RouteSpec("POST", "/api/can-monitor", "post_can_monitor", "startCanMonitor",
              "Attach a passive standalone CAN monitor to a local external SIL Kit registry",
              tags=("can",), request_model=CanMonitorStartRequest, response_model=CanMonitorResponse,
              error_statuses=(400, 401, 403, 409, 413, 415, 502, 503),
              description=(
                  "Starts `vehicle_sil_launch monitor` in passive RX-only autonomous mode attached to a loopback "
                  "`silkit://<loopback-host>:<port>` registry. Mutually exclusive with active simulation runs "
                  "(`409 already-running`). Requires launcher feature `can-monitor` (`400 unsupported` otherwise)."
              )),
    RouteSpec("POST", "/api/can-monitor/stop", "post_can_monitor_stop", "stopCanMonitor",
              "Disconnect the active standalone external CAN monitor",
              tags=("can",), request_model=CanMonitorStopRequest, response_model=CanMonitorResponse,
              request_body_required=False,
              error_statuses=(400, 401, 403, 413, 415),
              description=(
                  "Gracefully disconnects the active standalone external CAN monitor via stdin stop command + EOF with "
                  "process-group termination fallback. Idempotent when no monitor is active."
              )),
    RouteSpec("GET", "/api/can-codecs", "get_can_codecs", "listCanCodecs",
              "List registered CAN/J1939 runtime signal codec definitions",
              tags=("can",), optional_query_params=("network",),
              response_model=CanCodecsListResponse,
              error_statuses=(400, 401, 403),
              description=(
                  "Lists network-scoped CAN/J1939 signal codec definitions registered on this GUI server. "
                  "Reports `available: false` with a `reason` when the native C ABI v5+ library is unavailable."
              )),
    RouteSpec("POST", "/api/can-codecs/register", "post_can_codecs_register", "registerCanCodec",
              "Register a YAML, DBC, or canonical JSON signal codec definition on a CAN network",
              tags=("can",), request_model=CanCodecRegisterRequest, response_model=CanCodecRegisterResponse,
              max_body=MAX_CODEC_BODY,
              error_statuses=(400, 401, 403, 404, 409, 413, 415, 422, 503),
              description=(
                  "Converts a workspace-relative `.yaml`/`.yml`/`.dbc`/`.json` file (`file`) or uploaded definition "
                  "text (`filename` + `text`) into canonical schema v1 JSON and atomically registers it on `network`. "
                  "Rejects overlapping definitions on the same bus with `409 codec-conflict` (naming both files and "
                  "definitions) and rejects unsupported DBC multiplexing with `422 invalid-codec`."
              )),
    RouteSpec("POST", "/api/can-codecs/unregister", "post_can_codecs_unregister", "unregisterCanCodec",
              "Unregister one CAN/J1939 signal codec by id, clear a network, or clear all networks",
              tags=("can",), request_model=CanCodecUnregisterRequest, response_model=CanCodecUnregisterResponse,
              error_statuses=(400, 401, 403, 404, 413, 415, 503)),
    RouteSpec("POST", "/api/can-codecs/decode", "post_can_codecs_decode", "decodeCanRow",
              "Statelessly decode a selected Raw CAN frame or reconstructed J1939 message row",
              tags=("can",), request_model=CanCodecDecodeRequest, response_model=CanCodecDecodeResponse,
              error_statuses=(400, 401, 403, 413, 415, 503),
              description=(
                  "Decodes a selected Raw CAN frame (`kind: \"raw\"`) or reconstructed J1939 message (`kind: \"j1939\"`) "
                  "against definitions registered on `network`. Works identically for Live runs, `.canlog` replays, "
                  "external passive monitors, and browser-loaded `.timeline.json` degraded views. 64-bit integer fields "
                  "(`raw`, `raw_min`, `raw_max`) are always strings; incomplete J1939 transfers return transfer status "
                  "only with empty `signals`."
              )),
    RouteSpec("POST", "/api/can-codecs/decode-batch", "post_can_codecs_decode_batch", "decodeCanBatch",
              "Batch-decode visible Raw CAN frames and/or J1939 messages into lightweight row summaries",
              tags=("can",), request_model=CanCodecDecodeBatchRequest, response_model=CanCodecDecodeBatchResponse,
              max_body=MAX_DECODE_BATCH_BODY,
              error_statuses=(400, 401, 403, 413, 415, 503),
              description=(
                  "Decodes up to 2,000 Raw CAN frame rows (`kind: \"raw\"`) and/or reconstructed J1939 message rows "
                  "(`kind: \"j1939\"`) into bounded list-row summaries (`max_signals`: 1..64, default 6) under one "
                  "atomic `codec_revision` snapshot via a single C ABI batch call."
              )),
)
_ROUTE_MAX_BODY: dict[str, int] = {spec.handler: spec.max_body for spec in API_ROUTES}


def route_specs() -> tuple[RouteSpec, ...]:
    """Returns the declarative `/api/*` endpoint table (callable offline without instantiating `GuiServer`)."""
    return API_ROUTES


@dataclass
class Options:
    root: Path
    launcher: Launcher
    port: int
    token: str
    initial_file: str | None = None
    dev_origin: str | None = None
    web_dir: Path | None = None
    stop_timeout_s: float | None = None
    participant_start_timeout_ms: int = 30000
    participant_stop_timeout_ms: int = 10000
    external_registry_uri: str | None = None
    check_timeout_s: float = CHECK_TIMEOUT_S
    silent_after_s: float = SILENT_AFTER_S
    keep_runs: int = 4
    limits: Limits = field(default_factory=Limits)
    variable_limits: VariableLimits = field(default_factory=VariableLimits)
    can_limits: CanLimits = field(default_factory=lambda: CAN_LIMITS)
    # Internal to the tests: (address, token) or (address, token, run_id) -> a stand-in source of a run's
    # variables. None (always outside the tests): the launcher's control server over gRPC (control.GrpcSource),
    # whose library control.load() checks when the server is made (preflight.StartupError when it cannot be used).
    source: Callable[..., Source] | None = None
    save: bool = True  # POST api/config saves a text (not --no-save)
    # It also saves a text that changes the commands that run, and makes new files (--allow-command-changes)
    command_changes_allowed: bool = False
    runtime: LauncherRuntime | None = None
    auth: bool = True  # require token authentication on HTTP API and WebSocket (not --no-auth)
    check_runner: CheckRunner | None = None  # injectable stand-in for `check --json` subprocesses in tests
    can_codec_registry_factory: Callable[[], Any] | None = None  # injectable factory for CanCodecService tests
    direct_xl: tuple[Registration, ...] = ()
    xl_owner: DirectXlOwner | None = None  # shared Vector XL reservation owner (created per instance if omitted)


def _test_source_factory(source: Callable[..., Source]) -> control.SourceFactory:
    """A stand-in of the tests as the server's factory: it may take (address, token) or (address, token, run_id)."""
    import inspect

    try:
        params = inspect.signature(source).parameters.values()
        takes_run = sum(p.kind in (p.POSITIONAL_ONLY, p.POSITIONAL_OR_KEYWORD) for p in params) >= 3 or any(
            p.kind is p.VAR_POSITIONAL for p in params)
    except (TypeError, ValueError):
        takes_run = False

    def make(address: str, token: str | None, run_id: str | None) -> Source:
        return source(address, token or "", run_id) if takes_run else source(address, token or "")
    return make


class GuiServer:
    """Composition root wiring HTTP transport, security middleware, `ConfigService`, `RunManager`, and `WsGateway`."""

    def __init__(self, options: Options):
        if options.auth and not options.token:
            raise ValueError("Options.token must be non-empty when auth is enabled")
        if (options.launcher.stamp is not None or options.launcher.problems) and not options.launcher.usable:
            raise options.launcher.startup_error()
        self.o = options
        # The same check as the command line's, before anything is made: grpcio, protobuf and the stubs
        # (preflight.StartupError with the whole diagnostic when they cannot be used).
        source_factory = (control.source_factory(control.load()) if options.source is None
                          else _test_source_factory(options.source))
        self.instance = secrets.token_hex(8)
        # The panel modules are served under panels/<key>/ (a module cannot be imported with a header): this key
        # is not the token, gives only the reading of panel modules, and is told only with GET api/dashboard.
        self.panel_key = secrets.token_urlsafe(18)
        self.configs = ConfigService(
            options.root,
            options.launcher,
            panel_key=self.panel_key,
            participant_start_timeout_ms=options.participant_start_timeout_ms,
            participant_stop_timeout_ms=options.participant_stop_timeout_ms,
            check_timeout_s=options.check_timeout_s,
            command_changes_allowed=options.command_changes_allowed,
            check_runner=options.check_runner,
        )
        initial_file = options.initial_file if options.initial_file is not None else self.configs.default_simulation()
        self.runs = RunManager(
            instance=self.instance,
            launcher=options.launcher,
            configs=self.configs,
            runtime=options.runtime,
            initial_file=initial_file,
            stop_timeout_s=options.stop_timeout_s,
            participant_start_timeout_ms=options.participant_start_timeout_ms,
            participant_stop_timeout_ms=options.participant_stop_timeout_ms,
            external_registry_uri=options.external_registry_uri,
            check_timeout_s=options.check_timeout_s,
            silent_after_s=options.silent_after_s,
            keep_runs=options.keep_runs,
            limits=options.limits,
            variable_limits=options.variable_limits,
            can_limits=options.can_limits,
            source_factory=source_factory,
            save=options.save,
            command_changes_allowed=options.command_changes_allowed,
            auth=options.auth,
            xl_owner=options.xl_owner,
        )
        self.direct = DirectCatalog(self.configs, self.runs.xl_owner, options.direct_xl, self.runs.not_closing)
        self.can_codecs = CanCodecService(
            instance=self.instance,
            root=self.configs.root,
            registry_factory=options.can_codec_registry_factory,
        )
        self.configs.bind_runtime_hooks(
            not_closing=self.runs.not_closing,
            ensure_usable=self.runs.ensure_usable,
            facts=self.runs.facts,
            on_config_saved=self.runs.release_config,
            on_check_completed=self.can_codecs.sync_config_codecs,
        )
        self.can_monitor = CanMonitorManager(
            instance=self.instance,
            launcher=options.launcher,
            cwd=self.configs.root.root,
            can_limits=options.can_limits,
            not_closing=self.runs.not_closing,
            ensure_usable=self.runs.ensure_usable,
            is_run_active=self.runs.is_run_active,
            next_source_order=self.runs.next_can_source_order,
            on_state_changed=self.runs.push_allowed,
        )
        self.runs.bind_can_monitor_active(self.can_monitor.is_active)
        self.runs.bind_codec_sync_needed(
            lambda rel: self.can_codecs.available and self.can_codecs.needs_config_sync(rel)
        )
        self.ws = WsGateway(
            self.runs,
            can_monitor=self.can_monitor,
            auth=options.auth,
            token=options.token,
            variable_limits=options.variable_limits,
            can_limits=options.can_limits,
        )
        self.runs.bind_hub(
            self.ws.hub,
            self.ws.wake_watches,
            self.ws.wake_can,
            on_variables_ending=self.ws.flush_watches,
        )
        self.can_monitor.bind_hub(self.ws.hub, self.ws.wake_can)
        self.static = StaticFiles(options.web_dir)
        self.timeline_page = timelines.find_page_dir()
        self._timeline_warned = False  # the timeline page is missing: said once on stderr, at the first request
        self.client_dir = client_files.find_dir()
        self._client_warned = False  # the files that vsil/ serves are missing: said once on stderr, at the first request
        port = options.port
        self.hosts = {f"127.0.0.1:{port}"}
        self.origins = {f"http://127.0.0.1:{port}"}
        if options.dev_origin:
            self.origins.add(options.dev_origin)
            self.hosts.add(options.dev_origin.split("://", 1)[1])

    async def shutdown(self) -> None:
        """Orchestrates bounded shutdown across RunManager, CanMonitorManager, ConfigService, and WsGateway."""
        if not self.runs.begin_shutdown():
            return
        self.configs.cancel_checks()
        await self.can_monitor.shutdown()
        await self.runs.shutdown_runtime()
        self.configs.cancel_checks()  # one that was starting when the end began
        self.runs.warn_active_pids()
        await self.ws.shutdown()
        await self.runs.cleanup_timelines()
        await self.configs.cleanup()
        self.can_codecs.close()

    def kill_all(self) -> None:
        """Last-resort process-tree kill when shutdown exceeds its budget."""
        self.can_monitor.kill_all()
        self.runs.kill_all()
        self.configs.cancel_checks()

    # ------------------------------------------------------------ aiohttp application & middleware

    def app(self) -> web.Application:
        # MAX_BODY for every body (see _body), except routes whose RouteSpec declares a larger max_body
        app = web.Application(client_max_size=max(spec.max_body for spec in API_ROUTES),
                              middlewares=[self._headers, self._guard])

        async def _check_launcher(_app: web.Application) -> None:
            await self.o.launcher.probe()
            if not self.o.launcher.usable:
                raise self.o.launcher.startup_error()

        app.on_startup.append(_check_launcher)
        for spec in API_ROUTES:
            bound = getattr(self, spec.handler)
            if spec.method == "GET":
                app.router.add_get(spec.path, bound)
            else:
                app.router.add_post(spec.path, bound)
        app.router.add_get("/ws", self.websocket)
        app.router.add_route("*", "/api/{rest:.*}", self.api_not_found)
        app.router.add_get("/panels/{key}/{path:.*}", self.get_panel)
        app.router.add_get("/can-exports/{ticket}/{filename}", self.get_can_export_download)
        app.router.add_get("/timeline", self.get_timeline_page)
        app.router.add_get("/timeline/{name:.*}", self.get_timeline_page)
        app.router.add_get("/" + client_files.PATH.rstrip("/"), self.get_client_file)
        app.router.add_get(f"/{client_files.PATH}{{name:.*}}", self.get_client_file)
        app.router.add_get("/{path:.*}", self.get_static)
        return app

    @web.middleware
    async def _headers(self, request: web.Request, handler) -> web.StreamResponse:
        try:
            response = await handler(request)
        except web.HTTPException as e:  # the router's 404 and 405, aiohttp's 413
            code = {404: "not-found", 405: "method-not-allowed", 413: "too-large"}.get(e.status, "http-error")
            response = error(e.status, code, f"{request.method} {request.path}: {e.reason}")
        except Refused as e:
            response = error(e.status, e.code, str(e), e.detail)
        except Exception:
            log.exception("internal error on %s %s", request.method, request.path)
            response = error(500, "internal", "the GUI server failed on this request (a bug): its standard error "
                                              "has the details")
        if not isinstance(response, web.WebSocketResponse) or not response.prepared:
            for k, v in COMMON_HEADERS.items():
                response.headers.setdefault(k, v)
            if request.path.startswith("/api/") or request.path == "/ws":
                response.headers["Cache-Control"] = "no-store"
            else:
                response.headers.setdefault("Cache-Control", "no-cache")
        return response

    @web.middleware
    async def _guard(self, request: web.Request, handler) -> web.StreamResponse:
        """Host (against DNS rebinding), Origin (against other pages), the token (for the API)."""
        host = request.headers.get("Host", "").lower()
        if host not in self.hosts:
            return error(403, "forbidden-host", f"this server answers only to Host {' or '.join(sorted(self.hosts))}"
                                                ": open the URL the server printed")
        origin = request.headers.get("Origin")
        needs_origin = request.method not in ("GET", "HEAD") or request.path == "/ws"
        if (origin is not None or needs_origin) and origin not in self.origins:
            return error(403, "forbidden-origin",
                         f"Origin {origin or '(none)'} is not this server: requests that change something, and "
                         "WebSocket connections, are accepted only from the server's own page")
        if request.method == "OPTIONS":
            return error(403, "cors-not-allowed", "this server does not answer cross-origin requests")
        if request.path.startswith("/api/"):
            if self.o.auth and not self._token_ok(request.headers.get("Authorization", "")):
                response = error(401, "unauthorized",
                                 "missing or wrong token: send Authorization: Bearer <token>, the token in the URL "
                                 "the server printed (#token=...)")
                response.headers["WWW-Authenticate"] = "Bearer"
                return response
            if request.method == "POST" and request.body_exists and request.content_type != "application/json":
                return error(415, "unsupported-media-type", "send the body as JSON (Content-Type: application/json)")
        return await handler(request)

    def _token_ok(self, value: str) -> bool:
        scheme, _, given = value.partition(" ")
        return scheme.lower() == "bearer" and same_secret(given.strip(), self.o.token)

    async def _body(self, request: web.Request, *, max_size: int) -> dict:
        raw = await request.clone(client_max_size=max_size).read()
        try:
            return parse_json_object(raw, allow_non_finite=True)
        except ValueError as e:
            raise Refused(400, "invalid-json", str(e)) from None

    @staticmethod
    def _validate(model: type[T], body: dict, *, endpoint: str,
                  allowed_fields: tuple[str, ...] | None = None,
                  defer_file: bool = False) -> T:
        fields = allowed_fields if allowed_fields is not None else model_allowed_fields(model)  # type: ignore[arg-type]
        try:
            if defer_file:
                return validate_model_defer_file(model, body)[0]  # type: ignore[arg-type,return-value]
            return model.model_validate(body)  # type: ignore[attr-defined]
        except ValidationError as exc:
            code, message = format_validation_error(exc, endpoint=endpoint, allowed_fields=fields)
            raise Refused(400, code, message) from None

    async def _body_model(self, request: web.Request, model: type[T], *, endpoint: str,
                          max_size: int,
                          allowed_fields: tuple[str, ...] | None = None,
                          defer_file: bool = False) -> tuple[T, dict]:
        body = await self._body(request, max_size=max_size)
        return self._validate(model, body, endpoint=endpoint, allowed_fields=allowed_fields,
                              defer_file=defer_file), body

    # ------------------------------------------------------------ thin API route adapters

    def _require_direct_auth(self) -> None:
        self.runs.not_closing()
        if not self.o.auth:
            raise Refused(401, "unauthorized", "direct diagnostics require an authenticated GUI server")

    async def get_direct_candidates(self, request: web.Request) -> web.Response:
        self.runs.not_closing()
        candidates = await self.direct.candidates() if self.o.auth else []
        return web.json_response(dict(instance=self.instance, candidates=candidates))

    async def _direct_selection(self, request: web.Request) -> DirectSelection:
        req, _ = await self._body_model(request, DirectSelection, endpoint=request.path[1:], max_size=MAX_BODY)
        self._require_direct_auth()
        if req.instance != self.instance:
            raise Refused(409, "session-changed", "the GUI server changed", {"mutated": False})
        return req

    async def post_direct_prepare(self, request: web.Request) -> web.Response:
        req = await self._direct_selection(request)
        return web.json_response(await self.direct.prepare(req.id, req.version))

    async def post_direct_start(self, request: web.Request) -> web.Response:
        req = await self._direct_selection(request)
        return web.json_response(await self.direct.start(req.version, req.id))

    async def get_direct(self, request: web.Request) -> web.Response:
        targets = [
            dict(target=t.target, peer=t.peer, channel=t.value, state=t.state,
                 result=t.diagnostic_result.outcome if t.diagnostic_result else None,
                 shared_bus=t.virtual_bus_crosstalk)
            for t in self.runs.xl_owner.targets()
        ]
        return web.json_response(dict(instance=self.instance, targets=targets))

    async def post_direct_stop(self, request: web.Request) -> web.Response:
        req, _ = await self._body_model(request, DirectStopRequest, endpoint="api/direct/stop-all",
                                        max_size=_ROUTE_MAX_BODY["post_direct_stop"])
        self.runs.not_closing()
        owner = self.runs.xl_owner
        if req.instance != self.instance or owner.is_stop_all_active:
            raise Refused(409, "selection-stale", "refresh the direct diagnostic targets", {"mutated": False})
        results = await owner.stop_all(expected_targets=tuple(req.targets),
                                       timeout_s=self.o.participant_stop_timeout_ms / 1000 + 3)
        return web.json_response(dict(instance=self.instance, results=[
            dict(target=r.target, request=r.request, release=r.release, reason=r.reason) for r in results
        ]))

    async def get_app(self, request: web.Request) -> web.Response:
        return web.json_response(await self.runs.get_app())

    async def get_configs(self, request: web.Request) -> web.Response:
        return web.json_response(await self.configs.list_configs())

    async def get_config(self, request: web.Request) -> web.Response:
        return web.json_response(await self.configs.get_config(request.query.get("file")))

    async def post_config(self, request: web.Request) -> web.Response:
        self.configs.check_save_allowed()
        body = await self._body(request, max_size=_ROUTE_MAX_BODY["post_config"])
        return web.json_response(await self.configs.save_config(body))

    async def post_check(self, request: web.Request) -> web.Response:
        self.runs.not_closing()
        body = await self._body(request, max_size=_ROUTE_MAX_BODY["post_check"])
        return web.json_response(await self.configs.check(body))

    async def post_describe(self, request: web.Request) -> web.Response:
        self.runs.not_closing()
        req, body = await self._body_model(request, DescribeRequest, endpoint="api/describe",
                                           max_size=_ROUTE_MAX_BODY["post_describe"], defer_file=True)
        return web.json_response(await self.configs.describe(req, body.get("file")))

    async def post_connections(self, request: web.Request) -> web.Response:
        self.runs.not_closing()
        req, body = await self._body_model(request, ConnectionsRequest, endpoint="api/connections",
                                           max_size=_ROUTE_MAX_BODY["post_connections"], defer_file=True)
        return web.json_response(await self.configs.connections(req, body.get("file")))

    async def post_prepare(self, request: web.Request) -> web.Response:
        async with self.runs.prepare_guard():
            req, body = await self._body_model(request, PrepareRequest, endpoint="api/prepare",
                                               max_size=_ROUTE_MAX_BODY["post_prepare"], defer_file=True)
            return web.json_response(await self.runs.prepare(req, body.get("file")))

    async def post_run(self, request: web.Request) -> web.Response:
        self.runs.not_closing()
        req, body = await self._body_model(request, RunRequest, endpoint="api/run",
                                           max_size=_ROUTE_MAX_BODY["post_run"],
                                           allowed_fields=RUN_FIELDS, defer_file=True)
        return web.json_response(await self.runs.start_run(req, body))

    async def post_stop_session(self, request: web.Request) -> web.Response:
        req, _ = await self._body_model(request, StopSessionRequest, endpoint="api/stop-session",
                                        max_size=_ROUTE_MAX_BODY["post_stop_session"])
        return web.json_response(await self.runs.stop_session(req))

    async def post_time(self, request: web.Request) -> web.Response:
        self.runs.not_closing()
        body = await self._body(request, max_size=_ROUTE_MAX_BODY["post_time"])
        return web.json_response(await self.runs.send_time(body))

    async def post_write(self, request: web.Request) -> web.Response:
        self.runs.not_closing()
        body = await self._body(request, max_size=_ROUTE_MAX_BODY["post_write"])
        return web.json_response(await self.runs.write_variables(body))

    async def get_session(self, request: web.Request) -> web.Response:
        return web.Response(text=self.runs.get_session_payload(), content_type="application/json")

    async def get_run_snapshot(self, request: web.Request) -> web.Response:
        payload = await self.runs.get_run_snapshot(request.match_info["run_id"], request.query)
        return web.Response(text=encode(payload), content_type="application/json")

    async def post_step_and_read(self, request: web.Request) -> web.Response:
        if self.runs.closing:
            raise Refused(
                503,
                "shutting-down",
                "the GUI server is stopping: start it again to go on",
                step_error_detail(mutated=False, reason="shutting-down", phase="validate"),
            )
        try:
            body = await self._body(request, max_size=_ROUTE_MAX_BODY["post_step_and_read"])
        except Refused as exc:
            raise Refused(
                exc.status,
                exc.code,
                str(exc),
                step_error_detail(mutated=False, reason=exc.code, phase="validate"),
            ) from None
        fields = model_allowed_fields(StepAndReadRequest)
        try:
            req = StepAndReadRequest.model_validate(body, context={"limits": self.o.variable_limits})
        except ValidationError as exc:
            code, message = format_validation_error(
                exc, endpoint="api/runs/{run_id}/step-and-read", allowed_fields=fields,
            )
            raise Refused(
                400,
                code,
                message,
                step_error_detail(mutated=False, reason=code, phase="validate"),
            ) from None
        def _is_disconnected() -> bool:
            transport = request.transport
            return transport is None or transport.is_closing()

        payload = await self.runs.step_and_read(
            request.match_info["run_id"], req, is_disconnected=_is_disconnected
        )
        return web.Response(text=encode(payload), content_type="application/json")

    async def _local_peer_response(self, request: web.Request, req: PeerDefinitionsRequest) -> web.Response:
        def disconnected() -> bool:
            transport = request.transport
            return transport is None or transport.is_closing()

        # aiohttp keeps handlers alive on disconnect. Limit cancellation to this operation,
        # including an outstanding gRPC future, without cancelling unrelated run services.
        operation = asyncio.create_task(self.runs.local_peer(
            request.match_info["run_id"], req, is_disconnected=disconnected,
        ))
        try:
            while not operation.done():
                if disconnected():
                    operation.cancel()
                    break
                await asyncio.wait({operation}, timeout=0.05)
            return web.json_response(await operation)
        finally:
            if not operation.done():
                operation.cancel()
                await asyncio.gather(operation, return_exceptions=True)

    async def post_run_peer_definitions(self, request: web.Request) -> web.Response:
        self.runs.not_closing()
        req, _ = await self._body_model(request, PeerDefinitionsRequest, endpoint="api/runs/{run_id}/peers/definitions",
                                        max_size=_ROUTE_MAX_BODY["post_run_peer_definitions"])
        return await self._local_peer_response(request, req)

    async def post_run_peer_prepare(self, request: web.Request) -> web.Response:
        self.runs.not_closing()
        req, _ = await self._body_model(request, PeerPrepareRequest, endpoint="api/runs/{run_id}/peers/prepare",
                                        max_size=_ROUTE_MAX_BODY["post_run_peer_prepare"])
        return await self._local_peer_response(request, req)

    async def post_run_peer_attach(self, request: web.Request) -> web.Response:
        self.runs.not_closing()
        req, _ = await self._body_model(request, PeerAttachRequest, endpoint="api/runs/{run_id}/peers/attach",
                                        max_size=_ROUTE_MAX_BODY["post_run_peer_attach"])
        return await self._local_peer_response(request, req)

    async def post_run_peer_start(self, request: web.Request) -> web.Response:
        self.runs.not_closing()
        req, _ = await self._body_model(
            request,
            PeerStartRequest,
            endpoint="api/runs/{run_id}/peers/start",
            max_size=_ROUTE_MAX_BODY["post_run_peer_start"],
        )
        return web.json_response(await self.runs.start_peer(request.match_info["run_id"], req))

    async def post_run_peer_stop(self, request: web.Request) -> web.Response:
        self.runs.not_closing()
        req, _ = await self._body_model(
            request,
            PeerStopRequest,
            endpoint="api/runs/{run_id}/peers/stop",
            max_size=_ROUTE_MAX_BODY["post_run_peer_stop"],
        )
        return web.json_response(await self.runs.stop_peer(request.match_info["run_id"], req))

    async def get_dashboard(self, request: web.Request) -> web.Response:
        return web.json_response(await self.configs.dashboard(request.query.get("file")))

    async def get_scenarios(self, request: web.Request) -> web.Response:
        return web.json_response(await self.configs.scenarios(request.query.get("file")))

    async def post_scenario(self, request: web.Request) -> web.Response:
        self.configs.check_save_allowed()
        body = await self._body(request, max_size=_ROUTE_MAX_BODY["post_scenario"])
        return web.json_response(await self.configs.save_scenario(body))

    async def get_recording(self, request: web.Request) -> web.Response:
        directory = await self.configs.recordings_directory()
        return web.json_response(self.runs.get_recording(directory=directory))

    async def get_timeline(self, request: web.Request) -> web.StreamResponse:
        path, name = await self.runs.get_timeline_file(request.match_info["run_id"])
        return web.FileResponse(path, headers={"Content-Type": "application/json",
                                               "Content-Disposition": f'inline; filename="{name}"'})

    async def get_run_can_summary(self, request: web.Request) -> web.Response:
        return web.json_response(await self.runs.get_can_summary(request.match_info["run_id"]))

    async def get_run_can_frames(self, request: web.Request) -> web.Response:
        try:
            decode_mode = parse_can_decode_param(request.query)
        except ValueError as exc:
            raise Refused(400, "invalid-field", str(exc)) from None
        payload = await self.runs.query_can_frames(request.match_info["run_id"], request.query)
        if decode_mode == "summary":
            payload = await self.can_codecs.attach_frames_decode(payload)
        return web.json_response(payload)

    async def get_run_can_buckets(self, request: web.Request) -> web.Response:
        return web.json_response(await self.runs.get_can_buckets(request.match_info["run_id"], request.query))

    async def get_run_can_latest(self, request: web.Request) -> web.Response:
        try:
            decode_mode = parse_can_decode_param(request.query)
        except ValueError as exc:
            raise Refused(400, "invalid-field", str(exc)) from None
        payload = await self.runs.get_can_latest(request.match_info["run_id"], request.query)
        if decode_mode == "summary":
            payload = await self.can_codecs.attach_latest_decode(payload)
        return web.json_response(payload)

    async def get_run_can_j1939_messages(self, request: web.Request) -> web.Response:
        try:
            decode_mode = parse_can_decode_param(request.query)
        except ValueError as exc:
            raise Refused(400, "invalid-field", str(exc)) from None
        payload = await self.runs.query_can_j1939_messages(request.match_info["run_id"], request.query)
        if decode_mode == "summary":
            payload = await self.can_codecs.attach_j1939_decode(payload)
        return web.json_response(payload)

    async def get_run_can_j1939_message_detail(self, request: web.Request) -> web.Response:
        return web.json_response(
            await self.runs.get_can_j1939_message_detail(request.match_info["run_id"], request.match_info["seq"])
        )

    async def post_run_can_exports(self, request: web.Request) -> web.Response:
        self.runs.not_closing()
        body: dict[str, Any] = {}
        if request.body_exists:
            raw = await request.clone(client_max_size=_ROUTE_MAX_BODY["post_run_can_exports"]).read()
            if raw.strip():
                try:
                    body = parse_json_object(raw, allow_non_finite=True)
                except ValueError as e:
                    raise Refused(400, "invalid-json", str(e)) from None
        req = self._validate(
            CanExportCreateRequest,
            body,
            endpoint="api/runs/{run_id}/can/exports",
        )
        return web.json_response(await self.runs.create_can_export(request.match_info["run_id"], req))

    async def get_run_can_export(self, request: web.Request) -> web.StreamResponse:
        staged = await self.runs.get_can_export_by_id(
            request.match_info["run_id"],
            request.match_info["export_id"],
        )
        return web.FileResponse(
            staged.path,
            headers={
                "Content-Type": "text/plain; charset=utf-8",
                "Content-Disposition": f'attachment; filename="{staged.filename}"',
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
            },
        )

    async def get_can_monitor(self, request: web.Request) -> web.Response:
        return web.json_response(self.can_monitor.response_payload())

    async def post_can_monitor(self, request: web.Request) -> web.Response:
        self.runs.not_closing()
        req, _ = await self._body_model(request, CanMonitorStartRequest, endpoint="api/can-monitor",
                                        max_size=_ROUTE_MAX_BODY["post_can_monitor"])
        return web.json_response(await self.can_monitor.start(req))

    async def post_can_monitor_stop(self, request: web.Request) -> web.Response:
        if request.body_exists:
            raw = await request.clone(client_max_size=_ROUTE_MAX_BODY["post_can_monitor_stop"]).read()
            if raw.strip():
                try:
                    body = parse_json_object(raw, allow_non_finite=True)
                except ValueError as e:
                    raise Refused(400, "invalid-json", str(e)) from None
                self._validate(CanMonitorStopRequest, body, endpoint="api/can-monitor/stop")
        return web.json_response(await self.can_monitor.stop())

    async def get_can_codecs(self, request: web.Request) -> web.Response:
        nets = list(request.query.getall("network", []))
        if len(nets) > 1:
            raise Refused(400, "invalid-field", "network may be given at most once")
        return web.json_response(await self.can_codecs.list_codecs(nets[0] if nets else None))

    async def post_can_codecs_register(self, request: web.Request) -> web.Response:
        self.runs.not_closing()
        body = await self._body(request, max_size=_ROUTE_MAX_BODY["post_can_codecs_register"])
        has_file = "file" in body
        has_text = "text" in body
        if has_file == has_text:
            raise Refused(
                400,
                "invalid-field",
                "api/can-codecs/register requires either 'file' or 'text' and 'filename' (not both)",
            )
        if has_text:
            req_text = self._validate(CanCodecRegisterTextRequest, body, endpoint="api/can-codecs/register")
            return web.json_response(await self.can_codecs.register(req_text))
        req_file = self._validate(
            CanCodecRegisterFileRequest, body, endpoint="api/can-codecs/register", defer_file=True
        )
        return web.json_response(await self.can_codecs.register(req_file, raw_file=body.get("file")))

    async def post_can_codecs_unregister(self, request: web.Request) -> web.Response:
        self.runs.not_closing()
        req, _ = await self._body_model(
            request,
            CanCodecUnregisterRequest,
            endpoint="api/can-codecs/unregister",
            max_size=_ROUTE_MAX_BODY["post_can_codecs_unregister"],
        )
        return web.json_response(await self.can_codecs.unregister(req))

    async def post_can_codecs_decode(self, request: web.Request) -> web.Response:
        self.runs.not_closing()
        body = await self._body(request, max_size=_ROUTE_MAX_BODY["post_can_codecs_decode"])
        kind = body.get("kind")
        if kind == "raw":
            req_raw = self._validate(CanCodecDecodeRawRequest, body, endpoint="api/can-codecs/decode")
            return web.json_response(await self.can_codecs.decode(req_raw))
        if kind == "j1939":
            req_j1939 = self._validate(CanCodecDecodeJ1939Request, body, endpoint="api/can-codecs/decode")
            return web.json_response(await self.can_codecs.decode(req_j1939))
        raise Refused(400, "invalid-field", "kind must be 'raw' or 'j1939'")

    async def post_can_codecs_decode_batch(self, request: web.Request) -> web.Response:
        self.runs.not_closing()
        req, _ = await self._body_model(
            request,
            CanCodecDecodeBatchRequest,
            endpoint="api/can-codecs/decode-batch",
            max_size=_ROUTE_MAX_BODY["post_can_codecs_decode_batch"],
        )
        return web.json_response(await self.can_codecs.decode_batch(req))

    async def api_not_found(self, request: web.Request) -> web.Response:
        return error(404, "not-found", f"{request.method} {request.path}: no such API")

    async def websocket(self, request: web.Request) -> web.StreamResponse:
        return await self.ws.handle_ws(request)

    # ------------------------------------------------------------ thin static, panel, timeline, client adapters

    async def get_panel(self, request: web.Request) -> web.StreamResponse:
        """A panel module (dashboard.module_path): only with the panel key, as JavaScript, never sniffed."""
        not_found = web.Response(status=404, text="not found\n", content_type="text/plain")
        if not same_secret(request.match_info["key"], self.panel_key):
            return not_found
        body = await self.configs.read_panel_module(request.match_info["path"])
        if body is None:
            return not_found
        return web.Response(body=body, headers={"Content-Type": "text/javascript; charset=utf-8",
                                                "Cache-Control": "no-store"})

    async def get_can_export_download(self, request: web.Request) -> web.StreamResponse:
        """Stream a staged ASC export artifact via a single-purpose capability ticket + exact safe filename."""
        not_found = web.Response(
            status=404,
            text="not found\n",
            content_type="text/plain",
            headers={"Cache-Control": "no-store"},
        )
        staged = await self.runs.get_can_export_by_ticket(
            request.match_info["ticket"],
            request.match_info["filename"],
        )
        if staged is None:
            return not_found
        return web.FileResponse(
            staged.path,
            headers={
                "Content-Type": "text/plain; charset=utf-8",
                "Content-Disposition": f'attachment; filename="{staged.filename}"',
                "Cache-Control": "no-store",
                "X-Content-Type-Options": "nosniff",
            },
        )

    async def get_timeline_page(self, request: web.Request) -> web.StreamResponse:
        """The timeline viewer page (build/gui-timeline or packaged) under timeline/ (no token, as other screen assets)."""
        if "name" not in request.match_info:
            query = request.query_string
            return web.Response(status=308, headers={"Location": "/timeline/" + (f"?{query}" if query else "")})
        found = PAGE_FILES.get(request.match_info["name"])
        if found is None:
            return error(404, "not-found", f"GET {request.path}: the timeline page has no such file")
        if self.timeline_page is None:
            self.timeline_page = await asyncio.to_thread(timelines.find_page_dir)
        if self.timeline_page is None:
            self._warn_timeline_page(timelines.missing_message(where=True))
            return error(404, "not-found", timelines.missing_message())
        body = await asyncio.to_thread(read_page_file, self.timeline_page, found[0])
        if body is None:
            message = (f"GET {request.path}: {found[0]} of the timeline page cannot be read: build it again with "
                       f"`{timelines.BUILD_COMMAND}` in gui/web (in the tools archive: unpack it again)")
            self._warn_timeline_page(message)
            return error(404, "not-found", message)
        return web.Response(body=body, headers={"Content-Type": found[1]})

    def _warn_timeline_page(self, message: str) -> None:
        if not self._timeline_warned:
            self._timeline_warned = True
            log.warning("%s", message)

    async def get_client_file(self, request: web.Request) -> web.StreamResponse:
        """The client library, elements, subpath entries, and manifest-registered shared chunks under vsil/ (no token)."""
        name = request.match_info.get("name", "")
        raw_path = request.raw_path.split("?", 1)[0]
        if raw_path != f"/{client_files.PATH}{name}" or not client_files.is_known_name(name):
            return error(
                404,
                "not-found",
                f"GET {request.path}: the GUI server serves only "
                + ", ".join(f"/{client_files.PATH}{n}" for n in client_files.FILES)
                + f", and manifest-registered /{client_files.PATH}chunks/chunk-*.mjs",
            )
        if self.client_dir is None:
            self.client_dir = await asyncio.to_thread(client_files.find_dir)
        if self.client_dir is None:
            self._warn_client_files(client_files.missing_message(where=True))
            return error(404, "not-found", client_files.missing_message())
        loaded = await asyncio.to_thread(client_files.read_file, self.client_dir, name)
        if loaded is None:
            if name in client_files.FILES:
                message = (
                    f"GET {request.path}: {name} cannot be read: build it again with "
                    f"`{client_files.BUILD_COMMAND}` in gui/web (in the tools archive: unpack it again)"
                )
                self._warn_client_files(message)
                return error(404, "not-found", message)
            return error(
                404,
                "not-found",
                f"GET {request.path}: chunk is not available (a client/panel bundle may be out of date): "
                f"in the repository, run `npm --prefix gui/web run build` (or `{client_files.BUILD_COMMAND}` in gui/web); "
                "in the tools archive, unpack it again",
            )
        body, content_type = loaded
        return web.Response(body=body, headers={"Content-Type": content_type})

    def _warn_client_files(self, message: str) -> None:
        if not self._client_warned:
            self._client_warned = True
            log.warning("%s", message)

    async def get_static(self, request: web.Request) -> web.StreamResponse:
        not_found = web.Response(status=404, text="not found\n", content_type="text/plain")
        if request.headers.get("Service-Worker") == "script":
            return web.Response(status=404, text="the GUI server does not serve service workers\n",
                                content_type="text/plain")
        path, media, status = self.static.lookup(request.path, page_load(request))
        if status == 204:
            return web.Response(status=204)
        if status != 200:
            return not_found
        if path is None:
            return web.Response(text=NOT_BUILT, content_type="text/html", charset="utf-8")
        try:
            body = await asyncio.to_thread(self.static.read, path)
        except TooLarge:
            message = (f"{request.path}: larger than {MAX_FILE_BYTES // (1024 * 1024)} MiB, which the GUI server "
                       "does not serve: make the build split it (or leave its source maps out)")
            log.warning("%s", message)
            return web.Response(status=404, text=message + "\n", content_type="text/plain")
        if body is None:
            return not_found
        return web.Response(body=body, headers={"Content-Type": media})
