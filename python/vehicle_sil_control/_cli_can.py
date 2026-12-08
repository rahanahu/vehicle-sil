# SPDX-License-Identifier: MIT
"""Stdlib-only CLI helpers for CAN, reconstructed J1939, and signal-codec decoding.

Module-level imports are 100% Python 3.11+ standard-library-only (``python -S`` safe;
zero gRPC, zero PyYAML, and zero native-library loading at import time).
"""
from __future__ import annotations

import argparse
import math
import sys
from typing import Any, Callable, Literal, Mapping, Sequence

from .can_log import (
    J1939_STATUSES,
    J1939_TRANSPORTS,
    _normalize_prefix_arg,
    normalize_can_j1939_query_args,
)

DBC_MODES: tuple[str, ...] = ("auto", "raw", "j1939")
LIST_DATA_PREVIEW_MAX_BYTES: int = 16

_INT64_MIN: int = -(1 << 63)
_INT64_MAX: int = (1 << 63) - 1
_UINT64_MAX: int = (1 << 64) - 1


def _fmt_num_ms(ms_value: float | int | None) -> str:
    return "-" if ms_value is None else f"{float(ms_value):g} ms"


def fmt_j1939_id(j: Mapping[str, Any] | None) -> str:
    """Format decoded 29-bit J1939 ID fields for one-line CLI output."""
    if not j:
        return ""
    if j.get("da_hex") is not None:
        return f"PGN={j['pgn_hex']} SA={j['sa_hex']}->DA={j['da_hex']}"
    return f"PGN={j['pgn_hex']} SA={j['sa_hex']}->\u2014"


def parse_int_auto(text: str, label: str) -> int:
    """Parse a decimal or ``0x`` hex integer CLI argument."""
    try:
        return int(text, 0)
    except ValueError:
        raise ValueError(f"{label} must be an integer (decimal or 0x hex), got {text!r}") from None


def parse_int_list(
    values: Sequence[str] | None,
    label: str,
    *,
    min_val: int = 0,
    max_val: int | None = None,
) -> list[int] | None:
    """Parse a repeatable list of decimal or ``0x`` hex integer CLI arguments with range validation."""
    if not values:
        return None
    out: list[int] = []
    for raw in values:
        val = parse_int_auto(raw, label)
        if val < min_val or (max_val is not None and val > max_val):
            hi_s = f"..0x{max_val:X}" if max_val is not None else "+"
            raise ValueError(f"{label} must be in {min_val}{hi_s}, got {raw!r}")
        out.append(val)
    return out


def validate_da_and_da_kind(
    das: Sequence[int] | None,
    da_kind: str | None,
    raw_das: Sequence[str] | None = None,
) -> None:
    """Reject contradictory ``--da`` and ``--da-kind`` combinations."""
    if not das or da_kind is None:
        return
    if da_kind == "none":
        raise ValueError(
            "--da cannot be combined with --da-kind none (PDU2 frames have no destination address)"
        )
    if da_kind == "specific" and any(d == 0xFF for d in das):
        raise ValueError("--da 0xFF matches PDU1 global frames and conflicts with --da-kind specific")
    if da_kind == "global":
        for idx, d in enumerate(das):
            if d != 0xFF:
                raw_label = raw_das[idx] if (raw_das and idx < len(raw_das)) else f"0x{d:02X}"
                raise ValueError(
                    f"--da-kind global only matches destination address 0xFF (conflicts with --da {raw_label})"
                )


def validate_time_bounds(from_ms: float | None, to_ms: float | None) -> None:
    """Ensure ``--from-ms`` and ``--to-ms`` are finite, within int64 ns range, and ordered."""
    for label, val in (("--from-ms", from_ms), ("--to-ms", to_ms)):
        if val is None:
            continue
        if not math.isfinite(val):
            raise ValueError(f"{label} must be a finite number, got {val!r}")
        scaled = val * 1_000_000
        if not math.isfinite(scaled):
            raise ValueError(f"{label} out of int64 nanosecond range, got {val!r}")
        ns_val = int(round(scaled))
        if not (_INT64_MIN <= ns_val <= _INT64_MAX):
            raise ValueError(f"{label} out of int64 nanosecond range, got {val!r}")
    if from_ms is not None and to_ms is not None and from_ms > to_ms:
        raise ValueError(f"--from-ms ({from_ms:g}) must be <= --to-ms ({to_ms:g})")


def parse_codec_specs(
    raw_codecs: Sequence[str] | None,
    networks: Sequence[str] | None,
) -> list[tuple[str, str]]:
    """Parse repeatable ``--codec <NETWORK>=<FILE>`` (or bare ``<FILE>`` with a single ``--network``)."""
    if not raw_codecs:
        return []
    distinct_networks: list[str] = list(dict.fromkeys(networks or ()))
    specs: list[tuple[str, str]] = []
    for raw in raw_codecs:
        if not raw:
            raise ValueError("--codec value must not be empty; expected <NETWORK>=<FILE>")
        network, sep, file_path = raw.partition("=")
        if sep:
            if not network or not file_path:
                raise ValueError(
                    f"invalid --codec {raw!r}: expected <NETWORK>=<FILE> with non-empty network and path"
                )
            specs.append((network, file_path))
        else:
            if len(distinct_networks) != 1:
                raise ValueError(
                    f"bare --codec {raw!r} requires exactly one --network; "
                    "otherwise specify --codec <NETWORK>=<FILE>"
                )
            specs.append((distinct_networks[0], raw))
    return specs


def add_codec_flags(parser: argparse.ArgumentParser) -> None:
    """Register ``--codec`` and ``--dbc-mode`` flags on a CAN/J1939 parser."""
    parser.add_argument(
        "--codec",
        action="append",
        default=None,
        metavar="NETWORK=FILE",
        help="register a signal codec (.dbc, .yaml, .yml, .json) for NETWORK (repeatable; "
        "bare FILE is allowed only when exactly one --network is passed)",
    )
    parser.add_argument(
        "--dbc-mode",
        choices=DBC_MODES,
        default="auto",
        help="DBC message classification mode for .dbc files passed to --codec (default: auto)",
    )


def add_raw_can_query_flags(
    parser: argparse.ArgumentParser,
    *,
    include_exact: bool = True,
    include_latest: bool = False,
    j1939_cmd: str = "timeline j1939",
) -> None:
    """Register raw CAN frame query, summary, bucket, latest, and codec flags."""
    parser.add_argument("--network", action="append", default=None, help="filter by CAN network (repeatable)")
    parser.add_argument("--id", dest="can_id", default=None, help="CAN ID (decimal or 0x hex)")
    parser.add_argument(
        "--id-prefix",
        dest="can_id_prefix",
        default=None,
        help="hex prefix filter on raw CAN ID (exact numeric, zero-padded 3-digit STD / 8-digit EXT prefix, "
        "or unpadded hex prefix; e.g. '123' or '0x18F0')",
    )
    ext_grp = parser.add_mutually_exclusive_group()
    ext_grp.add_argument("--extended", action="store_true", default=False, help="29-bit extended frames only")
    ext_grp.add_argument("--standard", action="store_true", default=False, help="11-bit standard frames only")
    parser.add_argument(
        "--rtr",
        action=argparse.BooleanOptionalAction,
        default=None,
        help="filter by RTR frames (--rtr) or non-RTR frames (--no-rtr)",
    )
    parser.add_argument(
        "--fd",
        action=argparse.BooleanOptionalAction,
        default=None,
        help="filter by CAN FD frames (--fd) or classic CAN frames (--no-fd)",
    )
    parser.add_argument(
        "--pgn",
        default=None,
        help="raw 29-bit frame PGN (decimal or 0x hex); matches TP.CM (0xEC00)/TP.DT (0xEB00) frame headers, "
        f"not reconstructed J1939 payload PGNs (use '{j1939_cmd} --pgn' for reconstructed messages)",
    )
    parser.add_argument(
        "--pgn-prefix",
        default=None,
        help="hex prefix filter on raw 29-bit frame header PGN (exact numeric, 4/5-digit padded prefix, or "
        f"unpadded hex prefix; e.g. 'F00' or '0x1FF2'; use '{j1939_cmd} --pgn-prefix' for reconstructed messages)",
    )
    parser.add_argument("--sa", default=None, help="raw 29-bit J1939 source address (decimal or 0x hex)")
    parser.add_argument("--da", default=None, help="raw 29-bit J1939 destination address (decimal or 0x hex)")
    parser.add_argument(
        "--da-kind",
        choices=("specific", "global", "none"),
        default=None,
        help="J1939 destination kind: specific (PDU1 DA != 0xFF), global (PDU1 DA == 0xFF), or none (PDU2)",
    )
    parser.add_argument("--from-ms", type=float, default=None, help="lower virtual-time bound in ms (inclusive)")
    parser.add_argument("--to-ms", type=float, default=None, help="upper virtual-time bound in ms (inclusive)")
    parser.add_argument("--after-seq", type=int, default=None, help="return frames strictly after this 1-based seq")
    parser.add_argument("--before-seq", type=int, default=None, help="return frames strictly before this 1-based seq")
    parser.add_argument(
        "--direction",
        choices=("forward", "backward"),
        default=None,
        help="scan direction (default: forward; items are always returned in ascending seq order)",
    )
    parser.add_argument(
        "--scan-limit-chunks",
        type=int,
        default=None,
        help="max decoded chunks per call before returning a continuation cursor",
    )
    parser.add_argument("--limit", type=int, default=None, help="maximum frames to return (default: 100)")
    mode_grp = parser.add_mutually_exclusive_group()
    mode_grp.add_argument("--summary", action="store_true", default=False, help="show CAN retention summary")
    mode_grp.add_argument(
        "--buckets",
        type=int,
        default=None,
        metavar="N",
        help="aggregate matching CAN frames into N time buckets (1..500)",
    )
    if include_latest:
        mode_grp.add_argument(
            "--latest",
            action="store_true",
            default=False,
            help="show latest frame per (network, extended, id)",
        )
        parser.add_argument(
            "--max-keys",
            type=int,
            default=None,
            metavar="N",
            help="with --latest, cap distinct (network, extended, id) entries (1..65536; default: 4096)",
        )
    if include_exact:
        parser.add_argument(
            "--exact",
            action="store_true",
            default=False,
            help="with --buckets, decode every chunk for exact counts instead of header-level approximation",
        )
    add_codec_flags(parser)


def add_j1939_query_flags(
    parser: argparse.ArgumentParser,
    *,
    can_cmd: str = "timeline can",
) -> None:
    """Register reconstructed J1939 list, detail, and codec flags."""
    parser.add_argument(
        "--detail",
        type=int,
        default=None,
        metavar="FIRST_SEQ",
        help="show full reconstructed J1939 message detail and chronological constituent raw frames for "
        "canonical 1-based first_seq (mutually exclusive with list filter/paging flags)",
    )
    parser.add_argument("--network", action="append", default=None, help="filter by CAN network (repeatable)")
    parser.add_argument(
        "--pgn",
        action="append",
        default=None,
        help="reconstructed J1939 original PGN (decimal or 0x hex, repeatable); matches single-frame and "
        f"reassembled BAM/RTS-CTS payload PGNs (unlike '{can_cmd} --pgn', which matches raw frame headers)",
    )
    parser.add_argument(
        "--pgn-prefix",
        default=None,
        help="hex prefix filter on reconstructed original PGN (e.g. 'F00' or '0x1FF2')",
    )
    parser.add_argument(
        "--sa",
        action="append",
        default=None,
        help="J1939 source address 0..0xFF (decimal or 0x hex, repeatable)",
    )
    parser.add_argument(
        "--da",
        action="append",
        default=None,
        help="J1939 destination address 0..0xFF (decimal or 0x hex, repeatable)",
    )
    parser.add_argument(
        "--da-kind",
        choices=("specific", "global", "none"),
        default=None,
        help="J1939 destination kind: specific (PDU1 DA != 0xFF), global (PDU1 DA == 0xFF), or none (PDU2)",
    )
    parser.add_argument(
        "--transport",
        action="append",
        choices=J1939_TRANSPORTS,
        default=None,
        help="J1939 transport kind (repeatable)",
    )
    parser.add_argument(
        "--status",
        action="append",
        choices=J1939_STATUSES,
        default=None,
        help="J1939 transfer status (repeatable)",
    )
    parser.add_argument("--from-ms", type=float, default=None, help="lower virtual-time bound in ms (inclusive)")
    parser.add_argument("--to-ms", type=float, default=None, help="upper virtual-time bound in ms (inclusive)")
    parser.add_argument(
        "--after-at-ns",
        type=int,
        default=None,
        help="composite cursor lower virtual-time bound in ns (paired with --after-seq)",
    )
    parser.add_argument(
        "--after-seq",
        type=int,
        default=None,
        help="return messages strictly after this composite cursor (at_ns, first_seq)",
    )
    parser.add_argument(
        "--before-at-ns",
        type=int,
        default=None,
        help="composite cursor upper virtual-time bound in ns (paired with --before-seq)",
    )
    parser.add_argument(
        "--before-seq",
        type=int,
        default=None,
        help="return messages strictly before this composite cursor (at_ns, first_seq)",
    )
    parser.add_argument(
        "--direction",
        choices=("forward", "backward"),
        default=None,
        help="scan direction (default: forward; items are always returned in ascending (at_ns, first_seq) order)",
    )
    parser.add_argument(
        "--scan-limit-chunks",
        type=int,
        default=None,
        help="max decoded chunks per call before returning a continuation cursor",
    )
    parser.add_argument(
        "--limit",
        type=int,
        default=None,
        help="maximum messages to return in list mode (default: 100)",
    )
    parser.add_argument(
        "--full-data",
        action="store_true",
        default=False,
        help="in list mode, include full hex payload even when longer than 16 bytes",
    )
    add_codec_flags(parser)


def register_timeline_can_parser(
    tl_sub: Any,
    add_json_flag: Callable[[argparse.ArgumentParser], None],
) -> argparse.ArgumentParser:
    """Register ``timeline can`` subparser with raw-frame PGN contrast and codec flags."""
    epilog = (
        "Examples:\n"
        "  # Filter raw 29-bit wire frames (matches TP.CM 0xEC00 / TP.DT 0xEB00 headers, not payload PGNs):\n"
        "  python -S -m vehicle_sil_control timeline can run.timeline.canlog --pgn 0xEC00 --json\n"
        "  # Decode raw CAN frames using a DBC/YAML/JSON codec:\n"
        "  python -S -m vehicle_sil_control timeline can run.timeline.json --network CAN1 --codec vehicle.dbc --json\n"
        "  # For reconstructed J1939 messages (BAM/RTS-CTS original PGN), use 'timeline j1939':\n"
        "  python -S -m vehicle_sil_control timeline j1939 run.timeline.json --pgn 0x1FF20 --json\n"
    )
    tp = tl_sub.add_parser(
        "can",
        help="filter recorded raw CAN wire frames (with optional --codec decode)",
        description=(
            "Query raw CAN frames from a *.timeline.json or *.canlog file. "
            "--pgn filters the raw 29-bit CAN frame header PGN (including TP.CM 0xEC00 and TP.DT 0xEB00); "
            "use 'timeline j1939 --pgn' to filter by reconstructed J1939 original payload PGN."
        ),
        epilog=epilog,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    tp.add_argument("file", help="path to a *.timeline.json or *.canlog file")
    add_raw_can_query_flags(tp, include_exact=True, include_latest=False)
    add_json_flag(tp)
    return tp


def register_timeline_j1939_parser(
    tl_sub: Any,
    add_json_flag: Callable[[argparse.ArgumentParser], None],
) -> argparse.ArgumentParser:
    """Register ``timeline j1939`` subparser for reconstructed J1939 list/detail & signal decode."""
    epilog = (
        "Examples:\n"
        "  # Search reconstructed J1939 messages by original payload PGN (single-frame + BAM/RTS-CTS):\n"
        "  python -S -m vehicle_sil_control timeline j1939 run.timeline.json --network CAN1 --pgn 0x1FF20 --json\n"
        "  # Inspect full payload and chronological constituent raw frames for one message handle (first_seq):\n"
        "  python -S -m vehicle_sil_control timeline j1939 run.timeline.json --detail 1 --codec CAN1=wide.dbc --json\n"
        "  # For raw wire frames (including TP.CM 0xEC00 / TP.DT 0xEB00 headers), use 'timeline can':\n"
        "  python -S -m vehicle_sil_control timeline can run.timeline.json --pgn 0xEC00 --json\n"
    )
    tp = tl_sub.add_parser(
        "j1939",
        help="query reconstructed J1939 messages, inspect detail, and decode signals",
        description=(
            "Query reconstructed J1939 messages (1 message = 1 row across single-frame, BAM, and RTS/CTS) "
            "from a *.canlog file or a *.timeline.json with a verified binary .canlog sidecar. "
            "--pgn filters the reconstructed original payload PGN (unlike 'timeline can --pgn', which "
            "filters raw 29-bit wire frame headers)."
        ),
        epilog=epilog,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    tp.add_argument("file", help="path to a *.timeline.json (with .canlog sidecar) or *.canlog file")
    add_j1939_query_flags(tp)
    add_json_flag(tp)
    return tp


def register_live_can_parser(
    sub: Any,
    add_json_flag: Callable[[argparse.ArgumentParser], None],
) -> argparse.ArgumentParser:
    """Register live Control API ``can`` subparser with raw-frame PGN contrast, latest, and codec flags."""
    epilog = (
        "Examples:\n"
        "  # Check live CAN ring-buffer retention and per-network drops:\n"
        "  python -m vehicle_sil_control --server 127.0.0.1:8510 can --summary --json\n"
        "  # Filter raw 29-bit wire frames (matches TP.CM 0xEC00 / TP.DT 0xEB00 headers, not payload PGNs):\n"
        "  python -m vehicle_sil_control --server 127.0.0.1:8510 can --pgn 0xEC00 --json\n"
        "  # Latest frame per (network, extended, id) with DBC signal decoding:\n"
        "  python -m vehicle_sil_control --server 127.0.0.1:8510 can --latest --network CAN1 --codec vehicle.dbc --json\n"
        "  # For reconstructed live J1939 messages (BAM/RTS-CTS original PGN), use 'j1939':\n"
        "  python -m vehicle_sil_control --server 127.0.0.1:8510 j1939 --pgn 0x1FF20 --json\n"
    )
    p = sub.add_parser(
        "can",
        help="query live CAN ring buffer (raw frames, summary, buckets, latest, --codec)",
        description=(
            "Query raw CAN wire frames, retention summary, time buckets, or per-ID latest frames from a live "
            "Control Server run started with --record-can. --pgn filters the raw 29-bit CAN frame header PGN "
            "(including TP.CM 0xEC00 and TP.DT 0xEB00); use 'j1939 --pgn' to filter by reconstructed J1939 "
            "original payload PGN."
        ),
        epilog=epilog,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    add_raw_can_query_flags(p, include_exact=True, include_latest=True, j1939_cmd="j1939")
    add_json_flag(p)
    return p


def register_live_j1939_parser(
    sub: Any,
    add_json_flag: Callable[[argparse.ArgumentParser], None],
) -> argparse.ArgumentParser:
    """Register live Control API ``j1939`` subparser for reconstructed J1939 list/detail & signal decode."""
    epilog = (
        "Examples:\n"
        "  # Search live reconstructed J1939 messages by original payload PGN (single-frame + BAM/RTS-CTS):\n"
        "  python -m vehicle_sil_control --server 127.0.0.1:8510 j1939 --network CAN1 --pgn 0x1FF20 --json\n"
        "  # Inspect full payload and chronological constituent raw frames for one message handle (first_seq):\n"
        "  python -m vehicle_sil_control --server 127.0.0.1:8510 j1939 --detail 3 --codec CAN1=wide.dbc --json\n"
        "  # For raw wire frames (including TP.CM 0xEC00 / TP.DT 0xEB00 headers), use 'can':\n"
        "  python -m vehicle_sil_control --server 127.0.0.1:8510 can --pgn 0xEC00 --json\n"
    )
    p = sub.add_parser(
        "j1939",
        help="query live reconstructed J1939 messages, inspect detail, and decode signals",
        description=(
            "Query reconstructed J1939 messages (1 message = 1 row across single-frame, BAM, and RTS/CTS) "
            "from a live Control Server run started with --record-can. --pgn filters the reconstructed original "
            "payload PGN (unlike 'can --pgn', which filters raw 29-bit wire frame headers)."
        ),
        epilog=epilog,
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    add_j1939_query_flags(p, can_cmd="can")
    add_json_flag(p)
    return p


def _parse_int_bounded(text: str, label: str, *, min_val: int, max_val: int) -> int:
    val = parse_int_auto(text, label)
    if val < min_val or val > max_val:
        raise ValueError(f"{label} must be in {min_val}..0x{max_val:X}, got {text!r}")
    return val


def parse_raw_can_args(args: argparse.Namespace, *, is_live: bool = False) -> dict[str, Any]:
    """Validate and normalize CLI arguments for ``timeline can`` and live ``can``."""
    can_id = _parse_int_bounded(args.can_id, "--id", min_val=0, max_val=0x1FFFFFFF) if args.can_id is not None else None
    can_id_prefix = _normalize_prefix_arg(
        getattr(args, "can_id_prefix", None), "--id-prefix", error_cls=ValueError
    )
    pgn = _parse_int_bounded(args.pgn, "--pgn", min_val=0, max_val=0x3FFFF) if args.pgn is not None else None
    pgn_prefix = _normalize_prefix_arg(
        getattr(args, "pgn_prefix", None), "--pgn-prefix", error_cls=ValueError
    )
    sa = _parse_int_bounded(args.sa, "--sa", min_val=0, max_val=0xFF) if args.sa is not None else None
    da = _parse_int_bounded(args.da, "--da", min_val=0, max_val=0xFF) if args.da is not None else None
    da_kind = args.da_kind
    validate_da_and_da_kind([da] if da is not None else None, da_kind, [args.da] if args.da is not None else None)
    validate_time_bounds(args.from_ms, args.to_ms)

    summary = bool(args.summary)
    buckets = args.buckets
    exact = bool(getattr(args, "exact", False))
    latest = bool(getattr(args, "latest", False))
    max_keys = getattr(args, "max_keys", None)
    rtr: bool | None = getattr(args, "rtr", None)
    fd: bool | None = getattr(args, "fd", None)

    if exact and buckets is None:
        raise ValueError("--exact can only be used with --buckets")
    if max_keys is not None:
        if not latest:
            raise ValueError("--max-keys can only be used with --latest")
        if max_keys < 1 or max_keys > 65536:
            raise ValueError(f"--max-keys must be an integer in 1..65536, got {max_keys!r}")
    if buckets is not None and (buckets < 1 or buckets > 500):
        raise ValueError(f"--buckets must be an integer in 1..500, got {buckets!r}")
    if args.codec and (summary or buckets is not None):
        raise ValueError("--codec cannot be combined with --summary or --buckets")

    if latest:
        conflicting: list[str] = []
        latest_disallowed = (
            ("--id", args.can_id is not None),
            ("--id-prefix", getattr(args, "can_id_prefix", None) is not None),
            ("--extended", bool(args.extended)),
            ("--standard", bool(args.standard)),
            ("--rtr/--no-rtr", rtr is not None),
            ("--fd/--no-fd", fd is not None),
            ("--pgn", args.pgn is not None),
            ("--pgn-prefix", getattr(args, "pgn_prefix", None) is not None),
            ("--sa", args.sa is not None),
            ("--da", args.da is not None),
            ("--da-kind", da_kind is not None),
            ("--from-ms", args.from_ms is not None),
            ("--to-ms", args.to_ms is not None),
            ("--after-seq", args.after_seq is not None),
            ("--before-seq", args.before_seq is not None),
            ("--direction", args.direction is not None),
            ("--scan-limit-chunks", args.scan_limit_chunks is not None),
            ("--limit", args.limit is not None),
        )
        for flag, present in latest_disallowed:
            if present:
                conflicting.append(flag)
        if conflicting:
            raise ValueError(f"--latest cannot be combined with query-only flag(s): {', '.join(conflicting)}")

    limit = 100 if args.limit is None else args.limit
    if limit < 0 or (is_live and limit > 2000):
        hi_msg = "0..2000" if is_live else "a non-negative integer"
        raise ValueError(f"--limit must be {hi_msg}, got {limit!r}")
    if args.scan_limit_chunks is not None and (args.scan_limit_chunks < 0 or (is_live and args.scan_limit_chunks > 256)):
        hi_msg = "0..256" if is_live else "a non-negative integer"
        raise ValueError(f"--scan-limit-chunks must be {hi_msg}, got {args.scan_limit_chunks!r}")
    if args.after_seq is not None and (args.after_seq < 0 or args.after_seq > _UINT64_MAX):
        raise ValueError(f"--after-seq must be a non-negative uint64 integer, got {args.after_seq!r}")
    if args.before_seq is not None and (args.before_seq < 1 or args.before_seq > _UINT64_MAX):
        raise ValueError(f"--before-seq must be a positive uint64 integer, got {args.before_seq!r}")

    codec_specs = parse_codec_specs(args.codec, args.network)
    extended: bool | None = True if args.extended else (False if args.standard else None)
    return {
        "network": args.network,
        "can_id": can_id,
        "can_id_prefix": can_id_prefix,
        "extended": extended,
        "rtr": rtr,
        "fd": fd,
        "pgn": pgn,
        "pgn_prefix": pgn_prefix,
        "sa": sa,
        "da": da,
        "da_kind": da_kind,
        "from_ms": args.from_ms,
        "to_ms": args.to_ms,
        "after_seq": args.after_seq,
        "before_seq": args.before_seq,
        "direction": args.direction or "forward",
        "scan_limit_chunks": args.scan_limit_chunks,
        "limit": limit,
        "summary": summary,
        "buckets": buckets,
        "exact": exact,
        "latest": latest,
        "max_keys": max_keys,
        "codec_specs": codec_specs,
        "dbc_mode": args.dbc_mode,
    }


def parse_j1939_args(args: argparse.Namespace, *, is_live: bool = False) -> dict[str, Any]:
    """Validate and normalize CLI arguments for ``timeline j1939`` and live ``j1939``."""
    if args.detail is not None:
        if args.detail < 1 or args.detail > _UINT64_MAX:
            raise ValueError(f"--detail must be a positive integer >= 1, got {args.detail!r}")
        conflicting: list[str] = []
        list_only_checks = (
            ("--network", args.network is not None),
            ("--pgn", args.pgn is not None),
            ("--pgn-prefix", args.pgn_prefix is not None),
            ("--sa", args.sa is not None),
            ("--da", args.da is not None),
            ("--da-kind", args.da_kind is not None),
            ("--transport", args.transport is not None),
            ("--status", args.status is not None),
            ("--from-ms", args.from_ms is not None),
            ("--to-ms", args.to_ms is not None),
            ("--after-at-ns", args.after_at_ns is not None),
            ("--after-seq", args.after_seq is not None),
            ("--before-at-ns", args.before_at_ns is not None),
            ("--before-seq", args.before_seq is not None),
            ("--direction", args.direction is not None),
            ("--scan-limit-chunks", args.scan_limit_chunks is not None),
            ("--limit", args.limit is not None),
            ("--full-data", bool(args.full_data)),
        )
        for flag, present in list_only_checks:
            if present:
                conflicting.append(flag)
        if conflicting:
            raise ValueError(
                f"--detail cannot be combined with list-only flag(s): {', '.join(conflicting)}"
            )
        codec_specs = parse_codec_specs(args.codec, None)
        return {
            "mode": "detail",
            "first_seq": args.detail,
            "codec_specs": codec_specs,
            "dbc_mode": args.dbc_mode,
        }

    pgns = parse_int_list(args.pgn, "--pgn", min_val=0, max_val=0x3FFFF)
    sas = parse_int_list(args.sa, "--sa", min_val=0, max_val=0xFF)
    das = parse_int_list(args.da, "--da", min_val=0, max_val=0xFF)
    validate_da_and_da_kind(das, args.da_kind, args.da)
    validate_time_bounds(args.from_ms, args.to_ms)

    limit = 100 if args.limit is None else args.limit
    q = normalize_can_j1939_query_args(
        networks=args.network,
        pgns=pgns,
        pgn_prefix=args.pgn_prefix,
        sas=sas,
        das=das,
        da_kind=args.da_kind,
        transports=args.transport,
        statuses=args.status,
        from_ms=args.from_ms,
        to_ms=args.to_ms,
        direction=args.direction or "forward",
        after_at_ns=args.after_at_ns,
        after_seq=args.after_seq,
        before_at_ns=args.before_at_ns,
        before_seq=args.before_seq,
        limit=limit,
        scan_limit_chunks=args.scan_limit_chunks,
        max_limit=2000 if is_live else None,
        min_scan_limit_chunks=0,
        max_scan_limit_chunks=256 if is_live else None,
        error_cls=ValueError,
    )

    codec_specs = parse_codec_specs(args.codec, args.network)
    return {
        "mode": "list",
        "networks": args.network,
        "pgns": pgns,
        "pgn_prefix": q.pgn_prefix,
        "sas": sas,
        "das": das,
        "da_kind": q.filter.da_kind,
        "transports": list(q.transports) if q.transports is not None else None,
        "statuses": list(q.statuses) if q.statuses is not None else None,
        "from_ms": args.from_ms,
        "to_ms": args.to_ms,
        "after_at_ns": q.after_at_ns,
        "after_seq": q.after_seq,
        "before_at_ns": q.before_at_ns,
        "before_seq": q.before_seq,
        "direction": q.direction,
        "scan_limit_chunks": q.scan_limit_chunks,
        "limit": q.limit,
        "full_data": bool(args.full_data),
        "codec_specs": codec_specs,
        "dbc_mode": args.dbc_mode,
    }


def open_codec_registry(
    codec_specs: Sequence[tuple[str, str]],
    *,
    dbc_mode: Literal["auto", "raw", "j1939"] = "auto",
) -> Any:
    """Create and populate a :class:`CanCodecRegistry` from parsed ``(network, file)`` specs."""
    from .can_codec import CanCodecRegistry

    registry = CanCodecRegistry()
    try:
        for network, file_path in codec_specs:
            registry.register_file(network, file_path, mode=dbc_mode)
    except BaseException:
        registry.close()
        raise
    return registry


def format_codec_error(exc: Exception) -> str:
    """Format a codec exception (including structured Q8 conflict details) for stderr."""
    from .can_codec import CanCodecConflictError

    msg = str(exc)
    if isinstance(exc, CanCodecConflictError) and exc.conflicts:
        lines = [msg]
        for c in exc.conflicts:
            net = c.get("network", "")
            ex_f = c.get("existing_file", "")
            ex_d = c.get("existing_definition", "")
            in_f = c.get("incoming_file", "")
            in_d = c.get("incoming_definition", "")
            reason = c.get("reason", "")
            detail = f"  conflict on {net}: {in_f}:{in_d} overlaps {ex_f}:{ex_d}"
            if reason:
                detail += f" ({reason})"
            lines.append(detail)
        return "\n".join(lines)
    return msg


def decode_raw_can_items(items: list[dict[str, Any]], registry: Any) -> None:
    """Attach ``decoded`` from :meth:`CanCodecRegistry.decode_frame` to each raw CAN item."""
    for fr in items:
        fr["decoded"] = registry.decode_frame(fr)


def decode_can_latest_entries(entries: list[dict[str, Any]], registry: Any) -> None:
    """Attach ``decoded`` from :meth:`CanCodecRegistry.decode_frame` to each latest entry."""
    for entry in entries:
        entry["decoded"] = registry.decode_frame(entry["latest"])


def finalize_j1939_list_result(
    result: dict[str, Any],
    *,
    limit: int,
    full_data: bool = False,
    registry: Any = None,
) -> dict[str, Any]:
    """Decode against full in-memory payloads (if codec supplied) and compact list rows."""
    result["limit"] = limit
    result["truncated"] = bool(result.get("has_more", False))
    max_hex_chars = LIST_DATA_PREVIEW_MAX_BYTES * 2
    for item in result.get("items", []):
        if registry is not None:
            item["decoded"] = registry.decode_j1939_message(item)
        item.pop("frames", None)
        raw_hex = item.get("data") or ""
        if not full_data and len(raw_hex) > max_hex_chars:
            item["data_preview"] = raw_hex[:max_hex_chars]
            item["data_truncated"] = True
            item.pop("data", None)
        else:
            item["data_preview"] = raw_hex[:max_hex_chars]
            item["data_truncated"] = False
            item["data"] = raw_hex
    return result


def finalize_j1939_detail_result(
    result: dict[str, Any],
    *,
    registry: Any = None,
) -> dict[str, Any]:
    """Attach full ``decoded`` result to a found J1939 detail response when a codec is supplied."""
    if registry is not None and result.get("found") and result.get("message") is not None:
        result["decoded"] = registry.decode_j1939_message(result["message"])
    return result


def _format_signal_inline(sig: Mapping[str, Any]) -> str:
    name = sig.get("name", "?")
    state = sig.get("state", "")
    raw = sig.get("raw", "")
    if state == "valid":
        phys = sig.get("physical")
        enum_name = sig.get("enum_name")
        unit = sig.get("unit") or ""
        if phys is None and enum_name is not None:
            return f"{name}={enum_name} (raw={raw})"
        if phys is not None:
            phys_s = f"{phys:g}" if isinstance(phys, (int, float)) else str(phys)
            unit_s = f" {unit}" if unit else ""
            enum_s = f" [{enum_name}]" if enum_name else ""
            return f"{name}={phys_s}{unit_s}{enum_s} (raw={raw})"
        return f"{name}=raw({raw})"
    special = sig.get("special_name")
    if special:
        return f"{name}=<{state}:{special}> (raw={raw})"
    return f"{name}=<{state}> (raw={raw})"


def _print_decoded_summary(decoded: Mapping[str, Any], *, indent: str = "    ", multiline: bool = False) -> None:
    status = decoded.get("status", "unknown")
    defn = decoded.get("definition")
    def_name = defn.get("name") if isinstance(defn, Mapping) else None
    fname = decoded.get("filename")
    if status == "decoded":
        header = f"{def_name or '?'}" + (f" ({fname})" if fname else "")
        sigs = decoded.get("signals") or []
        if not sigs:
            print(f"{indent}decoded: {header} [no signals]")
            return
        if multiline:
            print(f"{indent}decoded: {header} [status={status}]")
            for sig in sigs:
                raw_hex = sig.get("raw_hex")
                hex_part = f" {raw_hex}" if raw_hex else ""
                print(f"{indent}  {_format_signal_inline(sig)}{hex_part}")
        else:
            joined = ", ".join(_format_signal_inline(sig) for sig in sigs)
            print(f"{indent}decoded: {header}: {joined}")
    elif status == "transfer_incomplete":
        tr_status = decoded.get("transfer_status") or "incomplete"
        def_part = f" ({def_name})" if def_name else ""
        reason = decoded.get("reason")
        reason_part = f" — {reason}" if reason else ""
        print(f"{indent}decoded: transfer_incomplete [{tr_status}]{def_part}{reason_part}")
    elif status == "unmatched":
        print(f"{indent}decoded: unmatched")
    else:
        def_part = f" ({def_name})" if def_name else ""
        reason = decoded.get("reason")
        reason_part = f" — {reason}" if reason else ""
        print(f"{indent}decoded: {status}{def_part}{reason_part}")


def _print_ring_retention_note(ret: Any) -> None:
    if not isinstance(ret, Mapping):
        return
    if ret.get("available") is False:
        print("  NOTE: live CAN recording is disabled (start run with --record-can)")
        return
    dropped = int(ret.get("dropped_frames", 0) or 0)
    untimed = int(ret.get("untimed_dropped", 0) or 0)
    if dropped > 0 or untimed > 0:
        print(
            f"  ring_retention: retained={ret.get('retained_frames', 0)}/{ret.get('total_frames', 0)} "
            f"dropped={dropped} untimed_dropped={untimed} "
            f"seq={ret.get('oldest_seq', 0)}..{ret.get('latest_seq', 0)}"
        )


def print_can_frames(data: Mapping[str, Any]) -> None:
    """Print raw CAN frame list (including optional per-frame ``decoded`` summaries)."""
    items = data.get("items", [])
    total = data.get("total")
    if total is not None:
        trunc = f" (showing {len(items)}/{total})" if data.get("truncated") else ""
        print(f"can_frames ({total}){trunc}:")
    else:
        meta_parts: list[str] = [f"showing {len(items)}"]
        if data.get("has_more"):
            meta_parts.append("more available")
        if data.get("scan_limited"):
            meta_parts.append("scan_limited")
        if data.get("cursor_seq") is not None:
            meta_parts.append(f"cursor_seq={data['cursor_seq']}")
        print(f"can_frames ({', '.join(meta_parts)}):")
    if data.get("requested_evicted"):
        print("  WARNING: requested range overlaps evicted frames")
    _print_ring_retention_note(data.get("retention"))
    for fr in items:
        j_info = fmt_j1939_id(fr.get("j1939"))
        j_s = f"\t{j_info}" if j_info else ""
        flags = (" FD" if fr.get("fd") else "") + (" RTR" if fr.get("rtr") else "")
        print(f"  {_fmt_num_ms(fr['at_ms'])}\t{fr['network']}\t{fr['id_hex']}{flags}\tdlc={fr['dlc']}\t{fr['data']}{j_s}")
        decoded = fr.get("decoded")
        if isinstance(decoded, Mapping):
            _print_decoded_summary(decoded, indent="    ", multiline=False)


def print_can_summary(data: Mapping[str, Any]) -> None:
    """Print CAN retention summary."""
    ret = data.get("retention", {})
    span = f"{_fmt_num_ms(ret.get('oldest_ms'))}..{_fmt_num_ms(ret.get('latest_ms'))}"
    print(
        f"can_summary: retained={ret.get('retained_frames', 0)}/{ret.get('total_frames', 0)} "
        f"dropped={ret.get('dropped_frames', 0)} untimed_dropped={ret.get('untimed_dropped', 0)} "
        f"seq={ret.get('oldest_seq', 0)}..{ret.get('latest_seq', 0)} time={span} "
        f"bytes={ret.get('retained_bytes', 0)}/{ret.get('max_bytes', 0)} chunks={ret.get('chunk_count', 0)}"
    )
    if ret.get("available") is False:
        print("  NOTE: live CAN recording is disabled (start run with --record-can)")
    elif not ret.get("clean_close", True) and ret.get("closed", True):
        print("  WARNING: unclean close (recovered forward from intact chunks)")
    for net in data.get("networks", []):
        print(
            f"  {net['name']}\ttotal={net['total_frames']} dropped={net['dropped_frames']} "
            f"untimed={net['untimed_dropped']}"
        )


def print_can_buckets(data: Mapping[str, Any]) -> None:
    """Print CAN time-bucket density summary."""
    buckets = data.get("buckets", [])
    parts = ["complete" if data.get("complete", True) else f"partial (cursor_seq={data.get('cursor_seq')})"]
    if data.get("approximate"):
        parts.append("approximate")
    status = ", ".join(parts)
    print(
        f"can_buckets ({len(buckets)}, {_fmt_num_ms(data.get('from_ms'))}..{_fmt_num_ms(data.get('to_ms'))}, {status}):"
    )
    _print_ring_retention_note(data.get("retention"))
    for b in buckets:
        if b["count"] > 0:
            print(
                f"  {_fmt_num_ms(b['from_ms'])}..{_fmt_num_ms(b['to_ms'])}\t"
                f"count={b['count']}\tseq={b['first_seq']}..{b['last_seq']}"
            )


def print_can_latest(data: Mapping[str, Any]) -> None:
    """Print per-(network, extended, id) latest CAN frame summary."""
    entries = data.get("entries", [])
    overflow = int(data.get("overflow", 0) or 0)
    ov_s = f", overflow={overflow}" if overflow > 0 else ""
    print(f"can_latest ({len(entries)} keys{ov_s}):")
    _print_ring_retention_note(data.get("retention"))
    for entry in entries:
        fr = entry["latest"]
        j_info = fmt_j1939_id(fr.get("j1939"))
        j_s = f"\t{j_info}" if j_info else ""
        flags = (" FD" if fr.get("fd") else "") + (" RTR" if fr.get("rtr") else "")
        int_s = (
            f"\tinterval={_fmt_num_ms(entry.get('last_interval_ms'))}"
            if entry.get("last_interval_ms") is not None
            else ""
        )
        print(
            f"  {_fmt_num_ms(fr.get('at_ms'))}\t{fr['network']}\t{fr['id_hex']}{flags}\t"
            f"count={entry.get('count', 0)}\tdlc={fr['dlc']}\t{fr['data']}{int_s}{j_s}"
        )
        decoded = entry.get("decoded")
        if isinstance(decoded, Mapping):
            _print_decoded_summary(decoded, indent="    ", multiline=False)


def print_j1939_list(data: Mapping[str, Any]) -> None:
    """Print compact reconstructed J1939 message list."""
    items = data.get("items", [])
    meta_parts: list[str] = [f"showing {len(items)}"]
    if data.get("has_more"):
        meta_parts.append("more available")
    if data.get("scan_limited"):
        meta_parts.append("scan_limited")
    if data.get("cursor_at_ns") is not None:
        meta_parts.append(f"cursor_at_ns={data['cursor_at_ns']}")
    if data.get("cursor_seq") is not None:
        meta_parts.append(f"cursor_seq={data['cursor_seq']}")
    print(f"j1939_messages ({', '.join(meta_parts)}):")
    if data.get("requested_evicted"):
        print("  WARNING: requested range overlaps evicted frames")
    _print_ring_retention_note(data.get("retention"))
    for item in items:
        pgn_s = item.get("pgn_hex") or "-"
        sa_s = item.get("sa_hex") or "-"
        da_s = item.get("da_hex") if item.get("da_hex") is not None else "\u2014"
        payload = item["data"] if "data" in item else item.get("data_preview", "")
        if item.get("data_truncated"):
            payload = f"{payload}..."
        abort_part = f" abort={item['abort_reason']}" if item.get("abort_reason") else ""
        print(
            f"  seq={item['first_seq']}\t{_fmt_num_ms(item.get('at_ms'))}\t{item['network']}\t"
            f"{item['transport']}\t{item['status']}{abort_part}\tPGN={pgn_s}\tSA={sa_s}->{da_s}\t"
            f"len={item.get('length', 0)}/{item.get('expected_length', 0)}\tframes={item.get('frame_count', 0)}\t"
            f"{payload}"
        )
        decoded = item.get("decoded")
        if isinstance(decoded, Mapping):
            _print_decoded_summary(decoded, indent="    ", multiline=False)


def print_j1939_detail(data: Mapping[str, Any], first_seq: int) -> None:
    """Print full reconstructed J1939 message detail and chronological constituent raw frames."""
    if not data.get("found"):
        if data.get("evicted"):
            ret = data.get("retention") or {}
            print(
                f"j1939_message seq={first_seq}: evicted "
                f"(retained ring range seq={ret.get('oldest_seq', 0)}..{ret.get('latest_seq', 0)})"
            )
        return

    msg = data["message"]
    abort_part = f" (abort_reason={msg['abort_reason']})" if msg.get("abort_reason") else ""
    print(
        f"j1939_message seq={msg['first_seq']} "
        f"(frames {msg['first_seq']}..{msg['last_seq']}, count={msg['frame_count']}):"
    )
    print(
        f"  network: {msg['network']} | transport: {msg['transport']} | "
        f"status: {msg['status']}{abort_part}"
    )
    ack_part = f", ack={_fmt_num_ms(msg.get('ack_at_ms'))}" if msg.get("ack_at_ms") is not None else ""
    print(
        f"  time: started={_fmt_num_ms(msg.get('started_at_ms'))}, "
        f"at={_fmt_num_ms(msg.get('at_ms'))}{ack_part}"
    )
    pgn_s = msg.get("pgn_hex") or "-"
    da_s = msg.get("da_hex") if msg.get("da_hex") is not None else "\u2014"
    print(
        f"  address: PGN={pgn_s} (pdu1={msg.get('pdu1')}) priority={msg.get('priority')} "
        f"SA={msg.get('sa_hex')} DA={da_s} ({msg.get('da_kind')})"
    )
    print(
        f"  payload: {msg.get('length', 0)}/{msg.get('expected_length', 0)} B "
        f"(packets={msg.get('packets_received', 0)}/{msg.get('packets_expected', 0)}, "
        f"retransmits={msg.get('retransmit_count', 0)}, conflicts={msg.get('conflicting_packets', 0)})"
    )
    if msg.get("data"):
        print(f"  data: {msg['data']}")
    else:
        print("  data: <none>")
    if data.get("partial_frames_evicted"):
        print("  WARNING: some constituent raw frames were evicted from the ring buffer")

    decoded = data.get("decoded")
    if isinstance(decoded, Mapping):
        _print_decoded_summary(decoded, indent="  ", multiline=True)

    frames = data.get("frames", [])
    print(f"  frames ({len(frames)}):")
    for entry in frames:
        fr = entry["frame"]
        tp_s = f" tp_seq={entry['tp_seq']}" if entry.get("tp_seq") is not None else ""
        flag_list: list[str] = []
        if entry.get("retransmit"):
            flag_list.append("retransmit")
        if entry.get("conflicting"):
            flag_list.append("conflicting")
        if entry.get("bad_packet"):
            flag_list.append("bad_packet")
        flags_s = f" [{','.join(flag_list)}]" if flag_list else ""
        print(
            f"    seq={fr['seq']}\t{_fmt_num_ms(fr.get('at_ms'))}\t{fr['network']}\t"
            f"{fr['id_hex']}\tdlc={fr['dlc']}\t{fr['data']}\t"
            f"role={entry['role']}{tp_s}\tdir={entry['direction']}{flags_s}"
        )


def run_timeline_can(
    args: argparse.Namespace,
    *,
    use_json: bool,
    is_can_log_file: Callable[[str], bool],
    dump_json: Callable[[Any], None],
) -> int:
    """Execute ``timeline can`` against a ``.canlog`` or ``.timeline.json`` file."""
    from .can_log import CanLogReader
    from .timeline import Timeline

    parsed = parse_raw_can_args(args)
    filter_kwargs: dict[str, Any] = {
        "network": parsed["network"],
        "can_id": parsed["can_id"],
        "can_id_prefix": parsed["can_id_prefix"],
        "extended": parsed["extended"],
        "rtr": parsed["rtr"],
        "fd": parsed["fd"],
        "pgn": parsed["pgn"],
        "pgn_prefix": parsed["pgn_prefix"],
        "sa": parsed["sa"],
        "da": parsed["da"],
        "da_kind": parsed["da_kind"],
        "from_ms": parsed["from_ms"],
        "to_ms": parsed["to_ms"],
    }
    bucket_kwargs: dict[str, Any] = {
        **filter_kwargs,
        "bucket_count": parsed["buckets"],
        "scan_limit_chunks": parsed["scan_limit_chunks"],
        "after_seq": parsed["after_seq"],
        "exact": parsed["exact"],
    }
    query_kwargs: dict[str, Any] = {
        **filter_kwargs,
        "direction": parsed["direction"],
        "after_seq": parsed["after_seq"],
        "before_seq": parsed["before_seq"],
        "limit": parsed["limit"],
        "scan_limit_chunks": parsed["scan_limit_chunks"],
    }
    if is_can_log_file(args.file):
        with CanLogReader(args.file) as reader:
            if parsed["summary"]:
                result = reader.summary()
            elif parsed["buckets"] is not None:
                result = reader.buckets(**bucket_kwargs)
            else:
                result = reader.query(**query_kwargs)
                result["limit"] = parsed["limit"]
                result["truncated"] = bool(result["has_more"])
                result["total"] = (
                    len(result["items"])
                    if not result["has_more"]
                    and parsed["after_seq"] is None
                    and parsed["before_seq"] is None
                    else None
                )
    else:
        with Timeline.load(args.file) as tl:
            if parsed["summary"]:
                result = tl.can_summary()
            elif parsed["buckets"] is not None:
                result = tl.can_buckets(**bucket_kwargs)
            else:
                result = tl.can_frames(**query_kwargs)

    if parsed["codec_specs"] and not parsed["summary"] and parsed["buckets"] is None:
        with open_codec_registry(parsed["codec_specs"], dbc_mode=parsed["dbc_mode"]) as registry:
            decode_raw_can_items(result["items"], registry)

    if use_json:
        dump_json(result)
    elif parsed["summary"]:
        print_can_summary(result)
    elif parsed["buckets"] is not None:
        print_can_buckets(result)
    else:
        print_can_frames(result)
    return 0


def run_timeline_j1939(
    args: argparse.Namespace,
    *,
    use_json: bool,
    is_can_log_file: Callable[[str], bool],
    dump_json: Callable[[Any], None],
) -> int:
    """Execute ``timeline j1939`` against a ``.canlog`` or verified ``.timeline.json`` file."""
    from .can_log import CanLogReader
    from .timeline import Timeline

    parsed = parse_j1939_args(args)
    if parsed["mode"] == "detail":
        first_seq = parsed["first_seq"]
        if is_can_log_file(args.file):
            with CanLogReader(args.file) as reader:
                result = reader.j1939_message_detail(first_seq)
        else:
            with Timeline.load(args.file) as tl:
                result = tl.can_j1939_message_detail(first_seq)
        if parsed["codec_specs"]:
            with open_codec_registry(parsed["codec_specs"], dbc_mode=parsed["dbc_mode"]) as registry:
                finalize_j1939_detail_result(result, registry=registry)
        else:
            finalize_j1939_detail_result(result, registry=None)
        if not result.get("found") and not result.get("evicted"):
            if use_json:
                dump_json(result)
            ret = result.get("retention")
            disabled_hint = (
                " (live CAN recording is disabled; start run with --record-can)"
                if isinstance(ret, Mapping) and ret.get("available") is False
                else ""
            )
            print(f"error: J1939 message with first_seq={first_seq} not found{disabled_hint}", file=sys.stderr)
            return 1
        if use_json:
            dump_json(result)
        else:
            print_j1939_detail(result, first_seq)
        return 0

    query_kwargs: dict[str, Any] = {
        "networks": parsed["networks"],
        "pgns": parsed["pgns"],
        "pgn_prefix": parsed["pgn_prefix"],
        "sas": parsed["sas"],
        "das": parsed["das"],
        "da_kind": parsed["da_kind"],
        "transports": parsed["transports"],
        "statuses": parsed["statuses"],
        "from_ms": parsed["from_ms"],
        "to_ms": parsed["to_ms"],
        "direction": parsed["direction"],
        "after_at_ns": parsed["after_at_ns"],
        "after_seq": parsed["after_seq"],
        "before_at_ns": parsed["before_at_ns"],
        "before_seq": parsed["before_seq"],
        "limit": parsed["limit"],
        "scan_limit_chunks": parsed["scan_limit_chunks"],
    }
    if is_can_log_file(args.file):
        with CanLogReader(args.file) as reader:
            result = reader.j1939_messages(**query_kwargs)
    else:
        with Timeline.load(args.file) as tl:
            result = tl.can_j1939_messages(**query_kwargs)

    if parsed["codec_specs"]:
        with open_codec_registry(parsed["codec_specs"], dbc_mode=parsed["dbc_mode"]) as registry:
            finalize_j1939_list_result(
                result,
                limit=parsed["limit"],
                full_data=parsed["full_data"],
                registry=registry,
            )
    else:
        finalize_j1939_list_result(
            result,
            limit=parsed["limit"],
            full_data=parsed["full_data"],
            registry=None,
        )

    if use_json:
        dump_json(result)
    else:
        print_j1939_list(result)
    return 0


def run_live_can(
    control: Any,
    parsed: Mapping[str, Any],
    *,
    use_json: bool,
    dump_json: Callable[[Any], None],
) -> int:
    """Execute live Control API ``can`` against an open :class:`Control` client."""
    filter_kwargs: dict[str, Any] = {
        "network": parsed["network"],
        "can_id": parsed["can_id"],
        "can_id_prefix": parsed["can_id_prefix"],
        "extended": parsed["extended"],
        "rtr": parsed["rtr"],
        "fd": parsed["fd"],
        "pgn": parsed["pgn"],
        "pgn_prefix": parsed["pgn_prefix"],
        "sa": parsed["sa"],
        "da": parsed["da"],
        "da_kind": parsed["da_kind"],
        "from_ms": parsed["from_ms"],
        "to_ms": parsed["to_ms"],
    }
    if parsed["summary"]:
        result = control.can_summary()
    elif parsed["buckets"] is not None:
        result = control.can_buckets(
            **filter_kwargs,
            bucket_count=parsed["buckets"],
            scan_limit_chunks=parsed["scan_limit_chunks"],
            after_seq=parsed["after_seq"],
            exact=parsed["exact"],
        )
    elif parsed["latest"]:
        max_keys = 4096 if parsed["max_keys"] is None else parsed["max_keys"]
        result = control.can_latest(max_keys=max_keys)
        if parsed["network"]:
            allowed = set(parsed["network"])
            result["entries"] = [
                entry for entry in result.get("entries", []) if entry["latest"].get("network") in allowed
            ]
        if parsed["codec_specs"]:
            with open_codec_registry(parsed["codec_specs"], dbc_mode=parsed["dbc_mode"]) as registry:
                decode_can_latest_entries(result.get("entries", []), registry)
    else:
        result = control.query_can_frames(
            **filter_kwargs,
            direction=parsed["direction"],
            after_seq=parsed["after_seq"],
            before_seq=parsed["before_seq"],
            limit=parsed["limit"],
            scan_limit_chunks=parsed["scan_limit_chunks"],
        )
        result["limit"] = parsed["limit"]
        result["truncated"] = bool(result["has_more"])
        result["total"] = (
            len(result["items"])
            if not result["has_more"]
            and parsed["after_seq"] is None
            and parsed["before_seq"] is None
            else None
        )
        if parsed["codec_specs"]:
            with open_codec_registry(parsed["codec_specs"], dbc_mode=parsed["dbc_mode"]) as registry:
                decode_raw_can_items(result["items"], registry)

    if use_json:
        dump_json(result)
    elif parsed["summary"]:
        print_can_summary(result)
    elif parsed["buckets"] is not None:
        print_can_buckets(result)
    elif parsed["latest"]:
        print_can_latest(result)
    else:
        print_can_frames(result)
    return 0


def run_live_j1939(
    control: Any,
    parsed: Mapping[str, Any],
    *,
    use_json: bool,
    dump_json: Callable[[Any], None],
) -> int:
    """Execute live Control API ``j1939`` against an open :class:`Control` client."""
    if parsed["mode"] == "detail":
        first_seq = parsed["first_seq"]
        result = control.get_can_j1939_message_detail(first_seq)
        if parsed["codec_specs"]:
            with open_codec_registry(parsed["codec_specs"], dbc_mode=parsed["dbc_mode"]) as registry:
                finalize_j1939_detail_result(result, registry=registry)
        else:
            finalize_j1939_detail_result(result, registry=None)
        if not result.get("found") and not result.get("evicted"):
            if use_json:
                dump_json(result)
            ret = result.get("retention")
            disabled_hint = (
                " (live CAN recording is disabled; start run with --record-can)"
                if isinstance(ret, Mapping) and ret.get("available") is False
                else ""
            )
            print(f"error: J1939 message with first_seq={first_seq} not found{disabled_hint}", file=sys.stderr)
            return 1
        if use_json:
            dump_json(result)
        else:
            print_j1939_detail(result, first_seq)
        return 0

    result = control.query_can_j1939_messages(
        networks=parsed["networks"],
        pgns=parsed["pgns"],
        pgn_prefix=parsed["pgn_prefix"],
        sas=parsed["sas"],
        das=parsed["das"],
        da_kind=parsed["da_kind"],
        transports=parsed["transports"],
        statuses=parsed["statuses"],
        from_ms=parsed["from_ms"],
        to_ms=parsed["to_ms"],
        direction=parsed["direction"],
        after_at_ns=parsed["after_at_ns"],
        after_seq=parsed["after_seq"],
        before_at_ns=parsed["before_at_ns"],
        before_seq=parsed["before_seq"],
        limit=parsed["limit"],
        scan_limit_chunks=parsed["scan_limit_chunks"],
    )
    if parsed["codec_specs"]:
        with open_codec_registry(parsed["codec_specs"], dbc_mode=parsed["dbc_mode"]) as registry:
            finalize_j1939_list_result(
                result,
                limit=parsed["limit"],
                full_data=parsed["full_data"],
                registry=registry,
            )
    else:
        finalize_j1939_list_result(
            result,
            limit=parsed["limit"],
            full_data=parsed["full_data"],
            registry=None,
        )

    if use_json:
        dump_json(result)
    else:
        print_j1939_list(result)
    return 0
