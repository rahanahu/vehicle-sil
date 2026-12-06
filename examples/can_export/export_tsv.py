# SPDX-License-Identifier: MIT
"""Export a selected CAN bus and time range from a .canlog or .timeline.json to custom TSV.

Demonstrates implementing the thin ``CanFrameWriter`` contract on top of
``vehicle_sil_control.can_export.export_can_log()`` using only the Python standard library
(``python -S`` safe, zero gRPC dependencies):

    PYTHONPATH=python python3 -S examples/can_export/export_tsv.py \\
        run.timeline.canlog --network CAN0 --from-ms 5000 --to-ms 6000 -o out.tsv
"""
from __future__ import annotations

import argparse
from collections import Counter
import json
import sys
from typing import Any, Literal, Sequence, TextIO

from vehicle_sil_control.can_export import (
    CanExportFormatError,
    CanFrame,
    ExportContext,
    WriterSummary,
    export_can_log,
)
from vehicle_sil_control.can_log import CanLogError


class CustomTsvWriter:
    """Example Classic-CAN TSV writer reporting value losses and skipped CAN FD frames."""

    mode: Literal["text", "binary"] = "text"

    def __init__(self, *, on_unsupported: Literal["error", "skip"] = "error") -> None:
        if on_unsupported not in ("error", "skip"):
            raise ValueError(f"on_unsupported must be 'error' or 'skip', got {on_unsupported!r}")
        self._on_unsupported = on_unsupported
        self._stream: TextIO | None = None
        self._written = 0
        self._skipped = 0
        self._value_losses: Counter[str] = Counter()
        self._skipped_reasons: Counter[str] = Counter()

    def begin(self, ctx: ExportContext, stream: TextIO) -> None:
        self._stream = stream
        self._written = 0
        self._skipped = 0
        self._value_losses.clear()
        self._skipped_reasons.clear()
        stream.write("# custom-can-tsv v1\n")
        safe_nets = ",".join(
            n.replace("\r", "\\r").replace("\n", "\\n") for n in ctx.selected_networks
        )
        stream.write(f"# networks: {safe_nets}\n")
        stream.write("time_us\tbus\tseq\tcan_id\textended\trtr\tdlc\tpayload_hex\n")

    def write_frame(self, frame: CanFrame) -> None:
        assert self._stream is not None
        if frame.fd:
            if self._on_unsupported == "error":
                raise CanExportFormatError(
                    f"custom TSV format does not support CAN FD frames (seq={frame.seq})"
                )
            self._skipped += 1
            self._skipped_reasons["can_fd_unsupported"] += 1
            return
        if frame.at_ns % 1_000 != 0:
            self._value_losses["timestamp_sub_us_truncated"] += 1
        time_us = frame.at_ns // 1_000
        id_str = f"0x{frame.can_id:08X}" if frame.extended else f"0x{frame.can_id:03X}"
        self._stream.write(
            f"{time_us}\t{frame.network}\t{frame.seq}\t{id_str}\t"
            f"{1 if frame.extended else 0}\t{1 if frame.rtr else 0}\t"
            f"{frame.dlc}\t{frame.data.hex().upper()}\n"
        )
        self._written += 1

    def finish(self) -> WriterSummary:
        return WriterSummary(
            format_name="custom-tsv",
            written_frames=self._written,
            skipped_frames=self._skipped,
            value_losses=dict(self._value_losses),
            skipped_reasons=dict(self._skipped_reasons),
            omitted_source_fields=(),
            assumed_target_defaults=(),
        )


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Export a specified CAN bus and time range to a custom TSV format."
    )
    parser.add_argument("input", help="path to a *.canlog or *.timeline.json file")
    parser.add_argument("-o", "--output", required=True, help="output TSV path (or '-' for stdout)")
    parser.add_argument("--network", action="append", default=None, help="CAN bus name (repeatable)")
    parser.add_argument("--from-ms", type=float, default=None, help="inclusive start time in ms")
    parser.add_argument("--to-ms", type=float, default=None, help="inclusive end time in ms")
    parser.add_argument(
        "--on-unsupported",
        choices=("error", "skip"),
        default="error",
        help="action on unsupported CAN FD frames (default: error)",
    )
    parser.add_argument("--json", action="store_true", default=False, help="print export report JSON")
    args = parser.parse_args(argv)

    if args.output == "-" and args.json:
        print("error: cannot combine '-o -' (stdout) with '--json'", file=sys.stderr)
        return 2

    out_target: Any = sys.stdout if args.output == "-" else args.output
    try:
        report = export_can_log(
            args.input,
            CustomTsvWriter(on_unsupported=args.on_unsupported),
            out_target,
            network=args.network,
            from_ms=args.from_ms,
            to_ms=args.to_ms,
        )
    except (CanLogError, OSError) as exc:
        print(f"error: {exc}", file=sys.stderr)
        return 1

    if args.json:
        print(json.dumps(report.to_dict(), indent=2))
    else:
        stream = sys.stderr if args.output == "-" else sys.stdout
        print(
            f"exported {report.execution.written_frames} frames "
            f"(matched={report.execution.matched_frames}, skipped={report.execution.skipped_frames}, "
            f"may_have_gaps={report.source_gaps.may_have_gaps})",
            file=stream,
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
