#!/usr/bin/env python3
"""Inspect Antigravity worker telemetry and lifecycle actions from transcript.jsonl.

  python3 .agents/scripts/swarm-telemetry.py <CONVERSATION_ID> [<CONVERSATION_ID> ...]

Prints one compact JSON line per conversation ID (stripping response text so the
Coordinator's own context stays lean) with `model`, `ctx`, `idle_min`,
`checkpoint_action` (`continue` when ctx < 250,000 else `rotate`),
`wake_action` (`reuse` when ctx < 85,000 or (ctx < 380,000 and idle_min < 3.5
for hydrogen models or < 11.5 for neon/carbon/unknown), else `rotate`), and
`escalate_action` (`model` when `wake_action == "reuse"` and ctx < 150,000,
else `rotate`; a `"stopped"` worker in `swarm{action:"status"}` must always
rotate).
Requires Python 3.11+ (standard library only).
"""

from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import sys
from pathlib import Path

WAKE_ALWAYS_REUSE_CTX = 85_000
ESCALATE_INPLACE_MAX_CTX = 150_000
CHECKPOINT_ROTATE_CTX = 250_000
WAKE_WARM_MAX_CTX = 380_000
WAKE_WARM_MAX_IDLE_MIN_HYDROGEN = 3.5
WAKE_WARM_MAX_IDLE_MIN_DEFAULT = 11.5
WAKE_WARM_MAX_IDLE_MIN = WAKE_WARM_MAX_IDLE_MIN_DEFAULT
TAIL_WINDOWS = (262_144, 2_097_152)


def _warm_max_idle_min(model: str | None) -> float:
    if model and "hydrogen" in model.lower():
        return WAKE_WARM_MAX_IDLE_MIN_HYDROGEN
    return WAKE_WARM_MAX_IDLE_MIN_DEFAULT


def _nonneg_int(val: object) -> int | None:
    if val is None:
        return 0
    if isinstance(val, bool) or not isinstance(val, int):
        return None
    return val if val >= 0 else None


def _home_dir() -> Path | None:
    """Resolve user home across POSIX and Windows without falling back to CWD or `/` on empty env vars."""
    if os.name == "nt":
        if "USERPROFILE" in os.environ and not os.environ["USERPROFILE"].strip():
            home_env = f"{os.environ.get('HOMEDRIVE', '')}{os.environ.get('HOMEPATH', '')}".strip()
            if home_env:
                return Path(home_env)
            fallback = os.environ.get("HOME", "").strip()
            return Path(fallback) if fallback else None
    elif "HOME" in os.environ and not os.environ["HOME"].strip():
        return None
    try:
        return Path.home()
    except RuntimeError:
        if os.name == "nt":
            fallback = os.environ.get("HOME", "").strip()
            return Path(fallback) if fallback else None
        return None


def _candidate_logs(cid: str, data_dirs: list[Path] | None = None) -> list[Path]:
    if not cid or "/" in cid or "\\" in cid or cid in (".", "..") or ".." in cid:
        return []
    if data_dirs is not None:
        roots = [Path(d).expanduser() for d in data_dirs]
    else:
        env_dir = os.environ.get("ANTIGRAVITY_DATA_DIR", "").strip()
        home = _home_dir()
        gemini_dirs = (
            sorted(p for p in (home / ".gemini").glob("antigravity*") if p.is_dir())
            if home is not None
            else []
        )
        roots = ([Path(env_dir).expanduser()] if env_dir else []) + gemini_dirs
    by_resolved: dict[Path, Path] = {}
    for root in roots:
        log_dir = root / "brain" / cid / ".system_generated" / "logs"
        for name in ("transcript.jsonl", "transcript_full.jsonl"):
            candidate = log_dir / name
            if candidate.is_file():
                try:
                    key = candidate.resolve()
                except OSError:
                    key = candidate
                by_resolved.setdefault(key, candidate)

    def _mtime(path: Path) -> float:
        try:
            return path.stat().st_mtime
        except OSError:
            return 0.0

    return sorted(
        by_resolved.values(),
        key=lambda p: (p.name != "transcript.jsonl", -_mtime(p)),
    )


def _find_latest_planner_response(log_path: Path) -> dict:
    try:
        size = log_path.stat().st_size
    except OSError:
        return {}
    if size <= 0:
        return {}
    windows = (*TAIL_WINDOWS, size)
    for win in windows:
        pos = max(0, size - win)
        try:
            with log_path.open("rb") as fp:
                fp.seek(pos)
                chunk = fp.read().decode("utf-8", errors="replace")
        except OSError:
            return {}
        lines = [ln.rstrip("\r") for ln in chunk.split("\n")]
        scan_lines = lines[1:] if pos > 0 else lines
        for line in reversed(scan_lines):
            if "PLANNER_RESPONSE" not in line:
                continue
            try:
                obj = json.loads(line)
            except ValueError:
                continue
            if (
                isinstance(obj, dict)
                and obj.get("type") == "PLANNER_RESPONSE"
                and (obj.get("input_tokens") is not None or obj.get("cache_read_tokens") is not None)
                and _nonneg_int(obj.get("input_tokens")) is not None
                and _nonneg_int(obj.get("cache_read_tokens")) is not None
            ):
                return obj
        if win >= size:
            break
    return {}


def _parse_idle_minutes(created_at: object, now: dt.datetime | None = None) -> float | None:
    if not isinstance(created_at, str) or not created_at.strip():
        return None
    raw = created_at.strip()
    if raw[-1:] in ("Z", "z"):
        raw = raw[:-1] + "+00:00"
    try:
        ts = dt.datetime.fromisoformat(raw)
    except ValueError:
        return None
    if ts.tzinfo is None:
        ts = ts.replace(tzinfo=dt.timezone.utc)
    ref = now if now is not None else dt.datetime.now(dt.timezone.utc)
    return round((ref - ts).total_seconds() / 60.0, 1)


def inspect_conversation(
    cid: str,
    *,
    data_dirs: list[Path] | None = None,
    now: dt.datetime | None = None,
) -> dict[str, object]:
    cands = _candidate_logs(cid, data_dirs=data_dirs)
    log_path = cands[0] if cands else None
    rec = _find_latest_planner_response(log_path) if log_path is not None else {}
    raw_model = rec.get("model") if rec else None
    model = raw_model.strip() if isinstance(raw_model, str) and raw_model.strip() else None
    if rec:
        inp = _nonneg_int(rec.get("input_tokens"))
        cr = _nonneg_int(rec.get("cache_read_tokens"))
        ctx: int | None = (inp + cr) if (inp is not None and cr is not None) else None
    else:
        ctx = None
    idle_min = _parse_idle_minutes(rec.get("created_at"), now=now) if rec else None

    if ctx is None:
        checkpoint_action = "unknown"
        wake_action = "unknown"
        escalate_action = "unknown"
    else:
        warm_idle_limit = _warm_max_idle_min(model)
        checkpoint_action = "continue" if ctx < CHECKPOINT_ROTATE_CTX else "rotate"
        if ctx < WAKE_ALWAYS_REUSE_CTX or (
            ctx < WAKE_WARM_MAX_CTX and idle_min is not None and idle_min < warm_idle_limit
        ):
            wake_action = "reuse"
        else:
            wake_action = "rotate"
        escalate_action = (
            "model" if (wake_action == "reuse" and ctx < ESCALATE_INPLACE_MAX_CTX) else "rotate"
        )

    return {
        "id": cid,
        "found": log_path is not None,
        "step": rec.get("step_index") if rec else None,
        "model": model,
        "ctx": ctx,
        "idle_min": idle_min,
        "checkpoint_action": checkpoint_action,
        "wake_action": wake_action,
        "escalate_action": escalate_action,
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python3 .agents/scripts/swarm-telemetry.py",
        description="Print compact JSON token/idle telemetry and lifecycle actions for Swarm workers.",
    )
    parser.add_argument(
        "conversation_ids",
        metavar="CONVERSATION_ID",
        nargs="+",
        help="One or more worker conversation_id UUIDs returned by swarm{action:'add'}.",
    )
    parser.add_argument(
        "--data-dir",
        action="append",
        type=Path,
        default=None,
        help="Optional Antigravity data directory override (may be repeated; defaults to $ANTIGRAVITY_DATA_DIR and ~/.gemini/antigravity*).",
    )
    args = parser.parse_args(argv)
    for cid in args.conversation_ids:
        info = inspect_conversation(cid.strip(), data_dirs=args.data_dir)
        print(json.dumps(info, separators=(",", ":")))
    return 0


if __name__ == "__main__":
    sys.exit(main())
