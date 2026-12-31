#!/usr/bin/env python3
"""GitHub Actions compiler & MSYS2 cache budget planner, local pruner, and save gate.

Used by `.github/workflows/ci.yml` to keep repository Actions cache usage below
the decimal 10 GB eviction boundary without deleting caches or adding write
permissions:

  scripts/ci_cache_policy.py plan-budget ...
      Runs once in `changes` (job-scoped `actions: read`). On current-HEAD
      `refs/heads/main` `push` / `workflow_dispatch` runs, fetches all pages of
      `/actions/caches` and `/actions/cache/usage`, validates pagination and
      usage consistency strictly, deducts dynamic reserves only for missing
      non-ccache `main` entries, demotes exact-hit `-{cpp_hash}` ccache
      presets behind Tier 2 while rotating the `#1` leader deterministically
      across all fitting existing presets via a Weyl low-discrepancy sequence
      (`WEYL_LN2`), and packs both MSYS2 variants (`msys2-release`, `msys2-control`)
      and all 9 ccache lineages into one unified decimal-10 GB budget:
        - Tier 1a: missing/diverged MSYS2 variants (always first).
        - Tier 1b / Tier 1.5: unsaved ccache presets (expandable up to
          `hard_cap_bytes`, Windows first) and synced MSYS2 recovery reserves
          (2 x 390 MB), alternating priority deterministically 50/50 by
          `sha256("msys2-first:<run_number>")` so neither can starve the other.
        - Tier 2 / Tier 3: among existing ccache presets that fit remaining
          budget (`t2_fit + t3_fit`), pick `#1` leader via Weyl low-discrepancy
          rotation (`WEYL_LN2`; verified max gap <= 25 runs on strides 1/2/4/7/9/18,
          while stateless linear steps can still alias at rational-convergent
          strides such as 22/44 or multiples of 2^32), then allocate leftover
          budget to Tier 2 before Tier 3.
      Fails closed (empty allowlists, exit 0) on API errors, pagination drift,
      usage/count mismatch, malformed payloads, stale SHA, or over-budget.

  scripts/ci_cache_policy.py check-dir-budget ...
      Measures a directory's compressed (zstd tar) or raw fallback size and
      gates uploads (e.g. MSYS2 environments) against `<= max_bytes`.

  scripts/ci_cache_policy.py prune-and-decide ...
      Runs in all 9 ccache lineages after a successful build. Measures pre-prune
      `.ccache` size, prunes stale objects on unfiltered builds (`--evict-older-than`
      + `ccache -c` with non-blocking fallback on unsupported versions), measures
      post-prune raw and estimated zstd tar sizes (even when upload is skipped),
      and gates `actions/cache/save` on ref, budget allowlist, miss/age rule,
      and per-preset size cap.

Requires Python 3.11+ (standard library only, `python -S` safe).
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass, field
from datetime import datetime, timezone
from decimal import Decimal
import functools
import hashlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import time
import urllib.error
import urllib.request
from typing import Any, Callable

import ci_msys2

DEFAULT_BUDGET_BYTES = ci_msys2.CACHE_LIMIT_BYTES
DEFAULT_SAFETY_MARGIN_BYTES = ci_msys2.MIN_HEADROOM_BYTES
DEFAULT_MIN_MISSES = 20
DEFAULT_MAX_MISSES_THRESHOLD = 60
DEFAULT_MISS_RATE_PCT = 5.0
DEFAULT_REFRESH_AGE_DAYS = 5.0
DEFAULT_MARGIN_SECONDS = 120
DEFAULT_MIN_AGE_SECONDS = 600
DEFAULT_HTTP_TIMEOUT_SECONDS = 20.0
MAX_CACHE_PAGES = 100
MAX_SAFE_INT = 10**15  # 1 PB / upper sanity bound to prevent float/int anomalies
MAX_USAGE_COUNT_DRIFT = 2
WEYL_LN2 = 2977044473  # round(ln(2) * 2^32) | 1: odd low-discrepancy multiplier for bounded-gap rotation
WEYL_PHI = 2654435769  # round((sqrt(5) - 1) / 2 * 2^32) | 1: independent multiplier for tight-budget pairing

# All 9 ccache lineages in `.github/workflows/ci.yml`:
#   preset -> (hard_cap_bytes aligned with CCACHE_MAXSIZE, is_windows)
PRESET_SPECS: dict[str, tuple[int, bool]] = {
    "windows-mingw-release": (860_000_000, True),
    "windows-mingw-control": (660_000_000, True),
    "linux-gcc-control": (2_100_000_000, False),
    "linux-clang-asan": (1_080_000_000, False),
    "linux-clang-tsan": (1_080_000_000, False),
    "linux-gcc-debug": (860_000_000, False),
    "linux-gcc-release": (760_000_000, False),
    "linux-gcc-static": (450_000_000, False),
    "linux-oldest-cmake": (450_000_000, False),
}
PRESET_ORDER: tuple[str, ...] = tuple(PRESET_SPECS.keys())

# Per-preset pruned zstd ccache snapshot admission floors for existing Tier 2 / Tier 3
# presets, grounded in measured pruned snapshots on `main` (Windows <= 62.6 MB;
# Linux 51.5 MB - 269.4 MB). Capping `min_req` here with safety margin lets recovery
# proceed when tight headroom opens while downstream `prune-and-decide` strictly
# rejects any actual pruned cache exceeding `grant`.
EXISTING_PRUNED_MIN_REQ_BYTES: dict[str, int] = {
    "windows-mingw-release": 100_000_000,  # measured pruned 53.7 MB
    "windows-mingw-control": 100_000_000,  # measured pruned 62.6 MB
    "linux-gcc-control": 350_000_000,      # measured pruned 269.4 MB
    "linux-clang-asan": 200_000_000,       # measured pruned 173.4 MB
    "linux-clang-tsan": 150_000_000,       # measured pruned 128.6 MB
    "linux-gcc-debug": 200_000_000,        # measured pruned 172.9 MB
    "linux-gcc-release": 100_000_000,      # measured pruned 84.0 MB
    "linux-gcc-static": 100_000_000,       # measured pruned 51.6 MB
    "linux-oldest-cmake": 100_000_000,     # measured pruned 51.5 MB
}
if tuple(EXISTING_PRUNED_MIN_REQ_BYTES.keys()) != PRESET_ORDER:
    raise RuntimeError("EXISTING_PRUNED_MIN_REQ_BYTES keys must match PRESET_ORDER")

TIGHT_BUDGET_THRESHOLD_BYTES = 350_000_000

# MSYS2 environment cache slots managed inside the same unified 10 GB budget.
MSYS2_DEFAULT_PKG_HASHES: dict[str, str] = {
    "release": "799b0a974204",
    "control": "434bfe660160",
}
MSYS2_VARIANT_ORDER: tuple[str, ...] = ("release", "control")
MSYS2_DEFAULT_SLOT_BYTES = 390_000_000
MSYS2_HARD_CAP_BYTES = 800_000_000
_MSYS2_KEY_RE = re.compile(r"^msys64-ucrt64-v\d+-(?P<imgver>.+)-(?P<pkg_hash>[0-9a-fA-F]{12})$")
_MSYS2_LOCK_KEY_RE = re.compile(
    r"^msys64-ucrt64-lock-v\d+-(?P<profile>release|control)-(?P<lock_hash>[0-9a-fA-F]{64})$"
)

NON_CCACHE_RESERVES = ci_msys2.NON_CCACHE_RESERVES

_SIZE_UNIT_KIB: dict[str, float] = {
    "kib": 1.0,
    "kb": 1000.0 / 1024.0,
    "mib": 1024.0,
    "mb": 1_000_000.0 / 1024.0,
    "gib": 1024.0 * 1024.0,
    "gb": 1_000_000_000.0 / 1024.0,
}

HttpGetter = Callable[[str, str, float], tuple[int, Any]]


@dataclass(frozen=True)
class CcacheStats:
    direct_hits: int
    preprocessed_hits: int
    misses: int
    cache_size_kib: int | None = None
    max_cache_size_kib: int | None = None
    source: str = "print-stats"

    @property
    def hits(self) -> int:
        return self.direct_hits + self.preprocessed_hits

    @property
    def cacheable(self) -> int:
        return self.hits + self.misses


@dataclass(frozen=True)
class BudgetPlan:
    reason: str
    allow_map: dict[str, int] = field(default_factory=dict)
    msys2_allow_map: dict[str, int] = field(default_factory=dict)
    cache_ages_days: dict[str, float] = field(default_factory=dict)
    current_used_bytes: int = 0
    remaining_budget_bytes: int = 0
    dynamic_reserve_bytes: int = 0
    missing_non_ccache: tuple[str, ...] = ()
    skipped_exact_hit: tuple[str, ...] = ()

    @property
    def msys2_allow_release(self) -> bool:
        return "msys2-release" in self.msys2_allow_map

    @property
    def msys2_allow_control(self) -> bool:
        return "msys2-control" in self.msys2_allow_map

    @property
    def msys2_max_release(self) -> int:
        return self.msys2_allow_map.get("msys2-release", 0)

    @property
    def msys2_max_control(self) -> int:
        return self.msys2_allow_map.get("msys2-control", 0)


@dataclass(frozen=True)
class DirBudgetDecision:
    label: str
    should_save: bool
    reason: str
    raw_bytes: int
    zstd_bytes: int
    effective_bytes: int
    max_bytes: int


@dataclass(frozen=True)
class PruneDecision:
    preset: str
    should_save: bool
    reason: str
    hits: int
    misses: int
    cacheable: int
    threshold: int
    evict_age: str
    pre_prune_bytes: int
    post_prune_bytes: int
    post_prune_zstd_bytes: int
    max_save_bytes: int


def parse_bool_flag(raw: str) -> bool:
    val = raw.strip().lower()
    if val in ("true", "1", "yes"):
        return True
    if val in ("false", "0", "no", ""):
        return False
    raise argparse.ArgumentTypeError(f"expected true or false, got {raw!r}")


def parse_msys2_pkg_hashes(raw: str) -> dict[str, str]:
    """Parse `release=<hex12>,control=<hex12>` into a validated variant -> hash dict."""
    if not raw or not raw.strip():
        return dict(MSYS2_DEFAULT_PKG_HASHES)
    parsed: dict[str, str] = {}
    for item in raw.split(","):
        part = item.strip()
        if not part:
            continue
        if "=" not in part:
            raise argparse.ArgumentTypeError(f"expected variant=hash, got {part!r}")
        variant, pkg_hash = (s.strip().lower() for s in part.split("=", 1))
        if variant not in MSYS2_VARIANT_ORDER or not re.fullmatch(r"[0-9a-f]{12}", pkg_hash):
            raise argparse.ArgumentTypeError(f"invalid MSYS2 pkg hash spec: {part!r}")
        parsed[variant] = pkg_hash
    if set(parsed) != set(MSYS2_VARIANT_ORDER):
        raise argparse.ArgumentTypeError("must provide both release=<hash> and control=<hash>")
    return parsed


def parse_msys2_lock_hashes(raw: str) -> dict[str, str] | None:
    """Parse `release=<hex64>,control=<hex64>` into a validated dict, or None when empty."""
    if not raw or not raw.strip():
        return None
    parsed: dict[str, str] = {}
    empty_values = 0
    for item in raw.split(","):
        part = item.strip()
        if not part:
            continue
        if "=" not in part:
            raise argparse.ArgumentTypeError(f"expected variant=hash, got {part!r}")
        variant, lock_hash = (s.strip().lower() for s in part.split("=", 1))
        if variant not in MSYS2_VARIANT_ORDER:
            raise argparse.ArgumentTypeError(f"invalid MSYS2 lock hash variant: {part!r}")
        if not lock_hash:
            empty_values += 1
            continue
        if not re.fullmatch(r"[0-9a-f]{64}", lock_hash):
            raise argparse.ArgumentTypeError(f"invalid MSYS2 lock hash spec: {part!r}")
        parsed[variant] = lock_hash
    if not parsed and empty_values == len(MSYS2_VARIANT_ORDER):
        return None
    if set(parsed) != set(MSYS2_VARIANT_ORDER):
        raise argparse.ArgumentTypeError("must provide both release=<hex64> and control=<hex64>")
    return parsed


@functools.lru_cache(maxsize=256)
def _parse_iso_timestamp_cached(raw: str) -> float | None:
    text = raw.strip()
    if not re.fullmatch(
        r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?)",
        text,
    ):
        return None
    normalized = re.sub(r"\.(\d{6})\d+(?=[Zz+-])", r".\1", text)
    if normalized.endswith(("Z", "z")):
        normalized = normalized[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(normalized)
    except ValueError:
        return None
    return dt.timestamp()


def parse_iso_timestamp(raw: str) -> float | None:
    """Parse a strict ISO-8601 timestamp with validated UTC or +/-HH:MM[:SS] offset."""
    if not isinstance(raw, str):
        return None
    return _parse_iso_timestamp_cached(raw)


def write_github_outputs(path: str | Path | None, values: dict[str, Any]) -> None:
    if not path:
        return
    out_path = Path(path)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with out_path.open("a", encoding="utf-8", newline="\n") as fh:
        for key, value in values.items():
            clean = str(value).replace("\r", " ").replace("\n", " ").strip()
            fh.write(f"{key}={clean}\n")


def append_step_summary(path: str | Path | None, markdown: str) -> None:
    if not path:
        return
    try:
        summary_path = Path(path)
        summary_path.parent.mkdir(parents=True, exist_ok=True)
        with summary_path.open("a", encoding="utf-8", errors="replace", newline="\n") as fh:
            fh.write(markdown if markdown.endswith("\n") else markdown + "\n")
    except OSError:
        pass


def _format_mb(num_bytes: int, allow_negative: bool = False) -> str:
    return "n/a" if num_bytes < 0 and not allow_negative else f"{num_bytes / 1_000_000:.1f} MB"


def _run_text(
    cmd: list[str],
    *,
    env: dict[str, str] | None = None,
    timeout: float | None = None,
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        cmd,
        env=env,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        stdin=subprocess.DEVNULL,
        timeout=timeout,
    )


def compute_threshold(
    cacheable: int,
    min_misses: int = DEFAULT_MIN_MISSES,
    max_misses_threshold: int = DEFAULT_MAX_MISSES_THRESHOLD,
    miss_rate_pct: float = DEFAULT_MISS_RATE_PCT,
) -> int:
    if cacheable <= 0:
        return 0
    pct_misses = math.ceil(Decimal(cacheable) * Decimal(str(miss_rate_pct)) / Decimal(100))
    return min(max_misses_threshold, max(min_misses, pct_misses))


def compute_evict_age(
    *,
    build_start_epoch: int,
    now_epoch: int,
    ctest_filter: str = "",
    margin_seconds: int = DEFAULT_MARGIN_SECONDS,
    min_age_seconds: int = DEFAULT_MIN_AGE_SECONDS,
) -> str:
    if ctest_filter.strip():
        return "none"
    if build_start_epoch > 0 and now_epoch >= build_start_epoch:
        return f"{max(min_age_seconds, (now_epoch - build_start_epoch) + margin_seconds)}s"
    return "7d"


# --- ccache stats parsing -------------------------------------------------------------------------------------------


def parse_print_stats(text: str) -> CcacheStats | None:
    """Parse tab/whitespace-separated `ccache --print-stats` output."""
    parsed: dict[str, int] = {}
    for line in text.splitlines():
        parts = line.strip().split()
        if len(parts) != 2:
            continue
        try:
            val = int(parts[1])
        except ValueError:
            continue
        if val < 0:
            return None
        parsed[parts[0]] = val
    if not all(k in parsed for k in ("direct_cache_hit", "preprocessed_cache_hit", "cache_miss")):
        return None
    return CcacheStats(
        direct_hits=parsed["direct_cache_hit"],
        preprocessed_hits=parsed["preprocessed_cache_hit"],
        misses=parsed["cache_miss"],
        cache_size_kib=parsed.get("cache_size_kibibyte", parsed.get("cache_size_kib")),
        max_cache_size_kib=parsed.get("max_cache_size_kibibyte", parsed.get("max_cache_size_kib")),
        source="print-stats",
    )


def _parse_size_to_kib(value_str: str, unit_str: str) -> int | None:
    factor = _SIZE_UNIT_KIB.get(unit_str.lower())
    if factor is None:
        return None
    try:
        return int(round(float(value_str) * factor))
    except ValueError:
        return None


def parse_human_stats(text: str) -> CcacheStats | None:
    """Fallback parser for human-readable `ccache -s` output (ccache 3.x and 4.x)."""
    if not text.strip():
        return None
    cache_size_kib = max_cache_size_kib = None
    m_size4 = re.search(
        r"Cache size\s*\((KiB|MiB|GiB|KB|MB|GB)\):\s*([0-9]+(?:\.[0-9]+)?)\s*/\s*([0-9]+(?:\.[0-9]+)?)",
        text,
        re.IGNORECASE,
    )
    if m_size4:
        cache_size_kib = _parse_size_to_kib(m_size4.group(2), m_size4.group(1))
        max_cache_size_kib = _parse_size_to_kib(m_size4.group(3), m_size4.group(1))
    else:
        m_cur3 = re.search(r"^\s*cache size\s+([0-9]+(?:\.[0-9]+)?)\s*(KiB|MiB|GiB|KB|MB|GB)\b", text, re.M | re.I)
        m_max3 = re.search(r"^\s*max cache size\s+([0-9]+(?:\.[0-9]+)?)\s*(KiB|MiB|GiB|KB|MB|GB)\b", text, re.M | re.I)
        if m_cur3:
            cache_size_kib = _parse_size_to_kib(m_cur3.group(1), m_cur3.group(2))
        if m_max3:
            max_cache_size_kib = _parse_size_to_kib(m_max3.group(1), m_max3.group(2))

    m3_dir = re.search(r"^\s*cache hit \(direct\)\s+(\d+)\b", text, re.M)
    m3_pre = re.search(r"^\s*cache hit \(preprocessed\)\s+(\d+)\b", text, re.M)
    m3_miss = re.search(r"^\s*cache miss\s+(\d+)\b", text, re.M)
    if m3_dir and m3_pre and m3_miss:
        return CcacheStats(int(m3_dir.group(1)), int(m3_pre.group(1)), int(m3_miss.group(1)), cache_size_kib, max_cache_size_kib, "human-s-v3")

    call_lines: list[str] = []
    for line in text.splitlines():
        if re.match(r"^\s*(?:Local|Remote)\s+storage:", line):
            break
        call_lines.append(line)
    call_section = "\n".join(call_lines)

    m4_dir = re.search(r"^\s*Direct:\s+(\d+)\b", call_section, re.M)
    m4_pre = re.search(r"^\s*Preprocessed:\s+(\d+)\b", call_section, re.M)
    m4_hits = re.search(r"^\s*Hits:\s+(\d+)\b", call_section, re.M)
    m4_miss = re.search(r"^\s*Misses:\s+(\d+)\b", call_section, re.M)
    if m4_miss and (m4_dir or m4_pre or m4_hits):
        direct = int(m4_dir.group(1)) if m4_dir else (0 if m4_pre else int(m4_hits.group(1)))
        preprocessed = int(m4_pre.group(1)) if m4_pre else 0
        return CcacheStats(direct, preprocessed, int(m4_miss.group(1)), cache_size_kib, max_cache_size_kib, "human-s-v4")

    if re.search(r"^\s*Local storage:", text, re.M) and m_size4 and not re.search(r"^\s*(?:Cacheable calls|Hits|Misses):", call_section, re.M):
        return CcacheStats(0, 0, 0, cache_size_kib, max_cache_size_kib, "human-s-v4-zero")
    return None


def read_ccache_stats(ccache_bin: str = "ccache", env: dict[str, str] | None = None) -> CcacheStats | None:
    """Read ccache statistics via `--print-stats`, falling back to `-s`."""
    for flag, parser in (("--print-stats", parse_print_stats), ("-s", parse_human_stats)):
        try:
            proc = _run_text([ccache_bin, flag], env=env)
        except OSError:
            continue
        if proc.returncode == 0:
            stats = parser(proc.stdout)
            if stats is not None:
                return stats
    return None


# --- Local size measurement & pruning -------------------------------------------------------------------------------


def dir_size_bytes(path: Path) -> int:
    """Sum regular file sizes under `path` (0 if absent)."""
    if not path.exists():
        return 0
    if path.is_file():
        try:
            return path.stat().st_size
        except OSError:
            return 0
    total = 0
    for root, _dirs, files in os.walk(path):
        for name in files:
            try:
                st = os.lstat(os.path.join(root, name))
            except OSError:
                continue
            if stat.S_ISREG(st.st_mode):
                total += st.st_size
    return total


def measure_zstd_tar_bytes(path: Path, tar_bin: str | None = None, zstd_bin: str | None = None) -> int:
    """Estimate actions/cache zstd archive size via `tar -cf - | zstd -3 -c` (-1 if unavailable)."""
    if not path.is_dir():
        return -1
    tar_exe = tar_bin if tar_bin is not None else shutil.which("tar")
    zstd_exe = zstd_bin if zstd_bin is not None else shutil.which("zstd")
    if not tar_exe or not zstd_exe:
        return -1

    resolved = path.resolve()
    tar_proc: subprocess.Popen[bytes] | None = None
    zstd_proc: subprocess.Popen[bytes] | None = None
    try:
        tar_proc = subprocess.Popen(
            [tar_exe, "-cf", "-", resolved.name],
            cwd=str(resolved.parent),
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            stdin=subprocess.DEVNULL,
        )
        zstd_proc = subprocess.Popen(
            [zstd_exe, "-3", "-T0", "-c", "-q"],
            stdin=tar_proc.stdout,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        )
        if tar_proc.stdout is not None:
            tar_proc.stdout.close()
        total = 0
        assert zstd_proc.stdout is not None
        while chunk := zstd_proc.stdout.read(65536):
            total += len(chunk)
        zstd_err = zstd_proc.stderr.read() if zstd_proc.stderr is not None else b""
        tar_err = tar_proc.stderr.read() if tar_proc.stderr is not None else b""
        if tar_proc.wait() != 0 or zstd_proc.wait() != 0:
            err_msg = (tar_err + b" " + zstd_err).decode("utf-8", errors="replace").strip()
            print(f"ci_cache_policy: warning: zstd archive estimate skipped: {err_msg}", file=sys.stderr)
            return -1
        return total
    except OSError as exc:
        print(f"ci_cache_policy: warning: zstd archive estimate skipped: {exc}", file=sys.stderr)
        return -1
    finally:
        for proc in (zstd_proc, tar_proc):
            if proc is None:
                continue
            for pipe in (proc.stdin, proc.stdout, proc.stderr):
                if pipe is not None:
                    try:
                        pipe.close()
                    except OSError:
                        pass
            if proc.poll() is None:
                try:
                    proc.kill()
                    proc.wait(timeout=5)
                except OSError:
                    pass


def run_ccache_prune(*, ccache_bin: str, evict_age: str, env: dict[str, str] | None = None) -> str:
    """Run `ccache --evict-older-than <evict_age>` and `ccache -c` with non-blocking fallback."""
    effective_age = evict_age
    try:
        evict_proc = _run_text([ccache_bin, "--evict-older-than", evict_age], env=env)
        if evict_proc.returncode != 0:
            detail = (evict_proc.stderr or evict_proc.stdout).strip()
            print(
                f"ci_cache_policy: warning: '{ccache_bin} --evict-older-than {evict_age}' failed "
                f"(exit {evict_proc.returncode}); continuing with cleanup only: {detail}",
                file=sys.stderr,
            )
            effective_age = "unsupported"
    except OSError as exc:
        print(f"ci_cache_policy: warning: unable to run '{ccache_bin} --evict-older-than': {exc}", file=sys.stderr)
        return "unsupported"

    try:
        clean_proc = _run_text([ccache_bin, "-c"], env=env)
        if clean_proc.returncode != 0:
            detail = (clean_proc.stderr or clean_proc.stdout).strip()
            print(f"ci_cache_policy: warning: '{ccache_bin} -c' failed (exit {clean_proc.returncode}): {detail}", file=sys.stderr)
    except OSError as exc:
        print(f"ci_cache_policy: warning: unable to run '{ccache_bin} -c': {exc}", file=sys.stderr)
    return effective_age


# --- Budget planner (`plan-budget`) ---------------------------------------------------------------------------------


def resolve_remote_main_sha(remote: str = "origin", timeout_seconds: float = DEFAULT_HTTP_TIMEOUT_SECONDS) -> str | None:
    """Resolve current `refs/heads/main` commit SHA via `git ls-remote`."""
    try:
        proc = _run_text(["git", "ls-remote", remote, "refs/heads/main"], timeout=timeout_seconds)
    except (OSError, subprocess.SubprocessError) as exc:
        print(f"ci_cache_policy: warning: git ls-remote {remote} refs/heads/main failed: {exc}", file=sys.stderr)
        return None
    if proc.returncode != 0:
        print(f"ci_cache_policy: warning: git ls-remote exited {proc.returncode}: {proc.stderr.strip()}", file=sys.stderr)
        return None
    for line in proc.stdout.splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[1] == "refs/heads/main" and re.fullmatch(r"[0-9a-fA-F]{40}", parts[0]):
            return parts[0].lower()
    return None


def _default_http_get_json(url: str, token: str, timeout_seconds: float) -> tuple[int, Any]:
    req = urllib.request.Request(
        url,
        headers={
            "Accept": "application/vnd.github+json",
            "Authorization": f"Bearer {token}",
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "vehicle-sil-ci-cache-policy",
        },
        method="GET",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout_seconds) as resp:
            return getattr(resp, "status", 200), json.loads(resp.read().decode("utf-8", errors="replace"))
    except urllib.error.HTTPError as exc:
        try:
            body = exc.read().decode("utf-8", errors="replace")
            return exc.code, json.loads(body) if body.strip() else None
        except (OSError, ValueError):
            return exc.code, None


def _is_bounded_int(val: Any, upper: int = MAX_SAFE_INT) -> bool:
    return isinstance(val, int) and not isinstance(val, bool) and 0 <= val <= upper


def _validate_cache_entry(entry: Any) -> dict[str, Any] | None:
    if not isinstance(entry, dict):
        return None
    key, ref, version = entry.get("key"), entry.get("ref"), entry.get("version")
    created_at, last_accessed_at = entry.get("created_at"), entry.get("last_accessed_at")
    if (
        not _is_bounded_int(entry.get("id"))
        or not isinstance(key, str)
        or not key.strip()
        or not isinstance(ref, str)
        or not ref.strip()
        or not isinstance(version, str)
        or not version.strip()
        or not _is_bounded_int(entry.get("size_in_bytes"))
        or parse_iso_timestamp(created_at) is None
        or parse_iso_timestamp(last_accessed_at) is None
    ):
        return None
    return entry


def fetch_all_caches(
    *,
    api_base: str,
    repo: str,
    token: str,
    timeout_seconds: float,
    http_get: HttpGetter = _default_http_get_json,
) -> tuple[list[dict[str, Any]] | None, str]:
    """Fetch every page of `GET /repos/{repo}/actions/caches` with strict pagination integrity."""
    base = api_base.rstrip("/")
    by_id: dict[int, dict[str, Any]] = {}
    expected_total: int | None = None

    for page in range(1, MAX_CACHE_PAGES + 1):
        url = f"{base}/repos/{repo}/actions/caches?per_page=100&page={page}"
        try:
            status, payload = http_get(url, token, timeout_seconds)
        except Exception as exc:  # noqa: BLE001 - fail-closed on any transport/JSON error
            print(f"ci_cache_policy: warning: GET {url} failed: {exc}", file=sys.stderr)
            return None, "api-error"
        if status != 200 or not isinstance(payload, dict):
            print(f"ci_cache_policy: warning: GET {url} returned status {status}", file=sys.stderr)
            return None, "api-error"

        total_count, items = payload.get("total_count"), payload.get("actions_caches")
        if not _is_bounded_int(total_count) or not isinstance(items, list):
            print(f"ci_cache_policy: warning: invalid payload from {url}", file=sys.stderr)
            return None, "api-invalid-payload"

        if expected_total is None:
            expected_total = total_count
        elif total_count != expected_total:
            print(
                f"ci_cache_policy: warning: total_count changed across pages ({expected_total} -> {total_count})",
                file=sys.stderr,
            )
            return None, "api-pagination-drift"

        for raw_entry in items:
            validated = _validate_cache_entry(raw_entry)
            if validated is None:
                print(f"ci_cache_policy: warning: invalid cache entry from {url}", file=sys.stderr)
                return None, "api-invalid-payload"
            cid = validated["id"]
            if cid in by_id:
                print(f"ci_cache_policy: warning: duplicate cache id {cid} across pages", file=sys.stderr)
                return None, "api-pagination-drift"
            by_id[cid] = validated

        if not items or len(by_id) >= expected_total or len(items) < 100:
            break

    if expected_total is None:
        return None, "api-error"
    if len(by_id) != expected_total:
        print(
            f"ci_cache_policy: warning: cache pagination count mismatch ({len(by_id)} != {expected_total})",
            file=sys.stderr,
        )
        return None, "api-pagination-drift"
    return list(by_id.values()), "ok"


def fetch_cache_usage(
    *,
    api_base: str,
    repo: str,
    token: str,
    timeout_seconds: float,
    http_get: HttpGetter = _default_http_get_json,
) -> tuple[tuple[int, int] | None, str]:
    """Fetch `GET /repos/{repo}/actions/cache/usage` -> `(active_size_bytes, active_count)`."""
    url = f"{api_base.rstrip('/')}/repos/{repo}/actions/cache/usage"
    try:
        status, payload = http_get(url, token, timeout_seconds)
    except Exception as exc:  # noqa: BLE001
        print(f"ci_cache_policy: warning: GET {url} failed: {exc}", file=sys.stderr)
        return None, "api-usage-error"
    if status != 200 or not isinstance(payload, dict):
        print(f"ci_cache_policy: warning: GET {url} returned status {status}", file=sys.stderr)
        return None, "api-usage-error"
    size, count = payload.get("active_caches_size_in_bytes"), payload.get("active_caches_count")
    if not _is_bounded_int(size) or not _is_bounded_int(count):
        print(f"ci_cache_policy: warning: invalid payload from {url}", file=sys.stderr)
        return None, "api-usage-error"
    return (size, count), "ok"


def _weyl_index(run_number: int, pool_len: int, multiplier: int = WEYL_LN2) -> int:
    """Deterministic low-discrepancy index in `[0, pool_len)`."""
    return (((max(0, int(run_number)) * multiplier) & 0xFFFFFFFF) * pool_len) >> 32


def _weyl_leader_index(run_number: int, pool_len: int) -> int:
    """Deterministic low-discrepancy leader index in `[0, pool_len)` (tested strides 1/2/4/7/9/18)."""
    return _weyl_index(run_number, pool_len, WEYL_LN2)


def _msys2_before_unsaved_ccache(run_number: int) -> bool:
    """Stride-independent 50% coin flip alternating synced MSYS2 vs unsaved ccache priority."""
    return hashlib.sha256(f"msys2-first:{int(run_number)}".encode("utf-8")).hexdigest()[0] in "01234567"


def _inspect_msys2_slots(
    main_caches: list[dict[str, Any]],
    msys2_pkg_hashes: dict[str, str],
    msys2_lock_hashes: dict[str, str] | None = None,
) -> tuple[list[tuple[int, str, int]], list[tuple[int, str, int]]]:
    """Inspect `msys2-release` and `msys2-control` on `refs/heads/main`.

    Returns `(urgent_slots, synced_slots)` where each element is `(order_idx, slot_name, slot_bytes)`.
    Missing or image-diverged variants are prioritized before unsaved ccache (Tier 1a); synced
    variants are reserved before Tier 2 ccache (Tier 1.5) so ccache churn can never starve MSYS2 recovery.
    """
    if msys2_lock_hashes:
        urgent: list[tuple[int, str, int]] = []
        synced: list[tuple[int, str, int]] = []
        for idx, variant in enumerate(MSYS2_VARIANT_ORDER):
            slot_name = f"msys2-{variant}"
            target_lock = msys2_lock_hashes[variant].lower()
            matches: list[tuple[float, int]] = []
            for entry in main_caches:
                m = _MSYS2_LOCK_KEY_RE.match(str(entry["key"]))
                if m and m.group("profile") == variant and m.group("lock_hash").lower() == target_lock:
                    ts = parse_iso_timestamp(str(entry["created_at"])) or 0.0
                    matches.append((ts, int(entry["size_in_bytes"])))
            if not matches:
                urgent.append((idx, slot_name, MSYS2_DEFAULT_SLOT_BYTES))
            else:
                _ts, existing_size = max(matches, key=lambda item: item[0])
                slot_bytes = max(MSYS2_DEFAULT_SLOT_BYTES, min(MSYS2_HARD_CAP_BYTES, existing_size))
                synced.append((idx, slot_name, slot_bytes))
        return urgent, synced

    per_variant: dict[str, tuple[str, float, int] | None] = {}
    for variant in MSYS2_VARIANT_ORDER:
        target_hash = msys2_pkg_hashes[variant].lower()
        matches_legacy: list[tuple[float, str, int]] = []
        for entry in main_caches:
            m = _MSYS2_KEY_RE.match(str(entry["key"]))
            if m and m.group("pkg_hash").lower() == target_hash:
                ts = parse_iso_timestamp(str(entry["created_at"])) or 0.0
                matches_legacy.append((ts, m.group("imgver"), int(entry["size_in_bytes"])))
        if matches_legacy:
            newest_ts, newest_img, newest_size = max(matches_legacy, key=lambda item: item[0])
            per_variant[variant] = (newest_img, newest_ts, newest_size)
        else:
            per_variant[variant] = None

    rel_info, ctrl_info = per_variant["release"], per_variant["control"]
    diverged: set[str] = set()
    if rel_info is not None and ctrl_info is not None and rel_info[0] != ctrl_info[0]:
        if rel_info[1] < ctrl_info[1]:
            diverged.add("release")
        elif ctrl_info[1] < rel_info[1]:
            diverged.add("control")
        else:
            diverged.update(("release", "control"))

    urgent: list[tuple[int, str, int]] = []
    synced: list[tuple[int, str, int]] = []
    for idx, variant in enumerate(MSYS2_VARIANT_ORDER):
        slot_name = f"msys2-{variant}"
        info = per_variant[variant]
        if info is None:
            urgent.append((idx, slot_name, MSYS2_DEFAULT_SLOT_BYTES))
        else:
            _img, _ts, existing_size = info
            slot_bytes = max(MSYS2_DEFAULT_SLOT_BYTES, min(MSYS2_HARD_CAP_BYTES, existing_size))
            if variant in diverged:
                urgent.append((idx, slot_name, slot_bytes))
            else:
                synced.append((idx, slot_name, slot_bytes))
    return urgent, synced


def compute_budget_plan(
    *,
    caches: list[dict[str, Any]],
    usage_bytes: int,
    usage_count: int,
    now_epoch: float,
    cpp_hash: str = "",
    run_number: int = 0,
    msys2_pkg_hashes: dict[str, str] | None = None,
    msys2_lock_hashes: dict[str, str] | None = None,
    msys2_env_id: str = "",
    ccache_source: str = "cache",
    budget_bytes: int = DEFAULT_BUDGET_BYTES,
    safety_margin_bytes: int = DEFAULT_SAFETY_MARGIN_BYTES,
) -> BudgetPlan:
    """Compute unified deterministic allowlists (ccache + MSYS2) within decimal 10 GB.

    Packing order:
      1. Missing or image-diverged MSYS2 variants (Tier 1a).
      2. Unsaved ccache presets (Tier 1b: Windows first, expandable grant up to hard_cap
         whenever `remaining >= 75% * hard_cap`).
      3. Synced MSYS2 variants (Tier 1.5: reserved before Tier 2 ccache so ccache churn
         never exhausts the 2 x 390 MB MSYS2 recovery headroom).
      4. Existing ccache presets (Tier 2 non-exact-hit + Tier 3 exact-hit `-${cpp_hash}`):
         admit candidates when `left >= min(latest_size, hard_cap, pruned_min_req)` using
         per-preset pruned zstd floors (`EXISTING_PRUNED_MIN_REQ_BYTES`: 100/150/200/350 MB).
         When `left < 350 MB` with stale Tier 2 Windows presets and no fitting non-Windows
         preset (`t2_fit + t3_fit`) at `>= DEFAULT_REFRESH_AGE_DAYS`, rotate the leader
         across stale Windows presets (`WEYL_LN2`) and pair a second fitting slot on 50%
         of runs (`WEYL_PHI`, independent of `WEYL_LN2`) so single-slot recovery still gets
         full `left` on the other 50%. Otherwise rotate `#1` leader unweighted across all
         fitting existing presets (`t2_fit + t3_fit`) via `WEYL_LN2`, and on 50% of runs
         (`WEYL_PHI`) reserve `min_t2` for Tier 2 whenever a Tier 3 leader and Tier 2
         candidate both fit (`left >= leader_min_req + min_t2`) while granting full `left`
         on the other 50% so slightly grown Tier 3 compiler updates can still recover.
    """
    if not _is_bounded_int(usage_bytes) or not _is_bounded_int(usage_count):
        print("ci_cache_policy: warning: usage values out of bounds", file=sys.stderr)
        return BudgetPlan(reason="api-invalid-payload")

    seen_ids: set[int] = set()
    listed_bytes = 0
    for entry in caches:
        if _validate_cache_entry(entry) is None:
            print("ci_cache_policy: warning: invalid cache entry in budget input", file=sys.stderr)
            return BudgetPlan(reason="api-invalid-payload")
        cid = int(entry["id"])
        if cid in seen_ids:
            print(f"ci_cache_policy: warning: duplicate cache id {cid}", file=sys.stderr)
            return BudgetPlan(reason="api-pagination-drift")
        seen_ids.add(cid)
        listed_bytes += int(entry["size_in_bytes"])
        if listed_bytes > MAX_SAFE_INT:
            print("ci_cache_policy: warning: aggregate cache size exceeds sanity bound", file=sys.stderr)
            return BudgetPlan(reason="api-invalid-payload")

    listed_count = len(caches)
    max_observed = max(listed_bytes, usage_bytes)
    if abs(usage_count - listed_count) > MAX_USAGE_COUNT_DRIFT:
        print(
            f"ci_cache_policy: warning: cache count mismatch (listed={listed_count}, usage={usage_count})",
            file=sys.stderr,
        )
        return BudgetPlan(reason="api-usage-count-mismatch", current_used_bytes=max_observed)

    allowed_drift = max(500_000_000, (max_observed * 15) // 100)
    if (listed_count > 0 and usage_count == 0 and listed_bytes > 100_000_000) or abs(listed_bytes - usage_bytes) > allowed_drift:
        print(
            f"ci_cache_policy: warning: cache size mismatch (listed={listed_bytes}, usage={usage_bytes})",
            file=sys.stderr,
        )
        return BudgetPlan(reason="api-usage-mismatch", current_used_bytes=max_observed)

    main_caches = [c for c in caches if c["ref"] == "refs/heads/main"]
    pkg_hashes = dict(MSYS2_DEFAULT_PKG_HASHES) if msys2_pkg_hashes is None else msys2_pkg_hashes

    dynamic_reserve, missing_non_ccache = ci_msys2.dynamic_cache_reserve(caches)
    remaining_budget = budget_bytes - max_observed - dynamic_reserve - safety_margin_bytes
    # Both legacy cache mode and lockfile mode cache MSYS2 roots in Actions Cache.
    msys2_urgent, msys2_synced = _inspect_msys2_slots(main_caches, pkg_hashes, msys2_lock_hashes)

    # ccache candidates:
    #   tier1_ccache: (sort_key, preset, min_required_bytes, hard_cap_bytes)
    #   tier2_ccache / tier3_ccache: (preset, min_required_bytes, hard_cap_bytes) in PRESET_ORDER
    tier1_ccache: list[tuple[tuple[int, int], str, int, int]] = []
    tier2_ccache: list[tuple[str, int, int]] = []
    tier3_ccache: list[tuple[str, int, int]] = []
    cache_ages_days: dict[str, float] = {}
    exact_hit_presets: list[str] = []

    # Existing snapshots still count toward usage after switching ordinary saves to GHCR.
    for idx, preset in enumerate(PRESET_ORDER if ccache_source == "cache" else ()):
        hard_cap, is_windows = PRESET_SPECS[preset]
        prefix = f"ccache-msys2-v2-{preset}-{msys2_env_id}-" if is_windows and msys2_env_id else f"ccache-{preset}-"
        entries = [c for c in main_caches if str(c["key"]).startswith(prefix)]
        if entries:
            newest = max(entries, key=lambda e: parse_iso_timestamp(str(e["created_at"])) or 0.0)
            newest_ts = parse_iso_timestamp(str(newest["created_at"])) or 0.0
            cache_ages_days[preset] = round(max(0.0, (now_epoch - newest_ts) / 86400.0) if newest_ts > 0 else 0.0, 2)
            latest_size = int(newest["size_in_bytes"])
            pruned_min_req = EXISTING_PRUNED_MIN_REQ_BYTES[preset]
            min_req = min(latest_size, hard_cap, pruned_min_req) if latest_size > 0 else (hard_cap * 75) // 100
            item = (preset, min_req, hard_cap)
            if cpp_hash and any(str(e["key"]).endswith(f"-{cpp_hash}") for e in entries):
                exact_hit_presets.append(preset)
                tier3_ccache.append(item)
            else:
                tier2_ccache.append(item)
        else:
            min_req = (hard_cap * 75) // 100
            tier1_ccache.append(((0 if is_windows else 1, idx), preset, min_req, hard_cap))

    if remaining_budget <= 0:
        return BudgetPlan(
            reason="over-budget",
            cache_ages_days=cache_ages_days,
            current_used_bytes=max_observed,
            remaining_budget_bytes=remaining_budget,
            dynamic_reserve_bytes=dynamic_reserve,
            missing_non_ccache=missing_non_ccache,
            skipped_exact_hit=tuple(exact_hit_presets),
        )

    tier1_ccache.sort(key=lambda item: item[0])

    allow_map: dict[str, int] = {}
    msys2_allow_map: dict[str, int] = {}
    left = remaining_budget

    # Tier 1a: missing or image-diverged MSYS2 variants (always first)
    for _idx, slot_name, slot_bytes in sorted(msys2_urgent, key=lambda item: item[0]):
        if slot_bytes <= left:
            msys2_allow_map[slot_name] = slot_bytes
            left -= slot_bytes

    def _pack_unsaved_ccache() -> None:
        nonlocal left
        for _key, preset, min_req, hard_cap in tier1_ccache:
            if left >= min_req:
                grant = min(hard_cap, left)
                allow_map[preset] = grant
                left -= grant

    def _pack_synced_msys2() -> None:
        nonlocal left
        for _idx, slot_name, slot_bytes in sorted(msys2_synced, key=lambda item: item[0]):
            if slot_bytes <= left:
                msys2_allow_map[slot_name] = slot_bytes
                left -= slot_bytes

    # Alternate synced MSYS2 reserves vs unsaved Tier 1b ccache 50/50 (stride-independent)
    # so an undersized cold ccache grant can never starve MSYS2 recovery across consecutive runs.
    if _msys2_before_unsaved_ccache(run_number):
        _pack_synced_msys2()
        _pack_unsaved_ccache()
    else:
        _pack_unsaved_ccache()
        _pack_synced_msys2()

    # Tier 2 (non-exact-hit existing) and Tier 3 (exact-hit existing):
    # Under tight headroom (< 350 MB) with stale Tier 2 Windows presets and no fitting
    # non-Windows preset (`pool`) at >= DEFAULT_REFRESH_AGE_DAYS, protect Windows recovery
    # by rotating the leader across `t2_win` (WEYL_LN2) and pairing a second fitting slot
    # on 50% of runs via an independent Weyl sequence (WEYL_PHI) so the other 50% grant
    # full `left` when a single preset exceeds `left - second_min_req`. Once any fitting
    # non-Windows preset reaches >= 5 days (or `t2_win` is empty / `left >= 350 MB`),
    # use unweighted Weyl rotation across `t2_fit + t3_fit`, alternating 50/50 (`WEYL_PHI`)
    # between capping a Tier 3 leader to `left - min_t2` (leaving room for Tier 2) and
    # granting full `left` (so slightly grown Tier 3 compiler updates can still save).
    t2_fit = [item for item in tier2_ccache if left >= item[1]]
    t3_fit = [item for item in tier3_ccache if left >= item[1]]
    pool = t2_fit + t3_fit
    if pool:
        t2_win = [item for item in t2_fit if PRESET_SPECS[item[0]][1]]
        aged_non_win = any(
            not PRESET_SPECS[item[0]][1] and cache_ages_days.get(item[0], 0.0) >= DEFAULT_REFRESH_AGE_DAYS
            for item in pool
        )
        if left < TIGHT_BUDGET_THRESHOLD_BYTES and t2_win and not aged_non_win:
            leader = t2_win[_weyl_leader_index(run_number, len(t2_win))]
            allow_pair = _weyl_index(run_number, 2, WEYL_PHI) == 0
            other_t2_win = [x for x in t2_win if x[0] != leader[0] and left >= leader[1] + x[1]]
            fit_second = (
                other_t2_win
                if other_t2_win
                else [x for x in pool if x[0] != leader[0] and left >= leader[1] + x[1]]
            )
            if allow_pair and fit_second:
                second = fit_second[_weyl_leader_index(run_number, len(fit_second))]
                leader_grant = min(leader[2], left - second[1])
                allow_map[leader[0]] = leader_grant
                left -= leader_grant
                rest = (
                    [second]
                    + [item for item in t2_fit if item[0] not in (leader[0], second[0])]
                    + [item for item in t3_fit if item[0] not in (leader[0], second[0])]
                )
            else:
                leader_grant = min(leader[2], left)
                allow_map[leader[0]] = leader_grant
                left -= leader_grant
                rest = [item for item in t2_fit if item[0] != leader[0]] + [
                    item for item in t3_fit if item[0] != leader[0]
                ]
            for preset, min_req, hard_cap in rest:
                if left >= min_req:
                    grant = min(hard_cap, left)
                    allow_map[preset] = grant
                    left -= grant
        else:
            leader = pool[_weyl_leader_index(run_number, len(pool))]
            leader_is_t3 = any(item[0] == leader[0] for item in t3_fit)
            ordered = (
                [leader]
                + [item for item in t2_fit if item[0] != leader[0]]
                + [item for item in t3_fit if item[0] != leader[0]]
            )
            reserve_for_t2 = _weyl_index(run_number, 2, WEYL_PHI) == 0
            min_t2 = min((item[1] for item in t2_fit), default=0)
            for idx, (preset, min_req, hard_cap) in enumerate(ordered):
                if left >= min_req:
                    if idx == 0 and leader_is_t3 and reserve_for_t2 and t2_fit and left >= min_req + min_t2:
                        grant = min(hard_cap, left - min_t2)
                    else:
                        grant = min(hard_cap, left)
                    allow_map[preset] = grant
                    left -= grant

    reason = "ok" if (allow_map or msys2_allow_map) else "budget-too-small"
    return BudgetPlan(
        reason=reason,
        allow_map=allow_map,
        msys2_allow_map=msys2_allow_map,
        cache_ages_days=cache_ages_days,
        current_used_bytes=max_observed,
        remaining_budget_bytes=remaining_budget,
        dynamic_reserve_bytes=dynamic_reserve,
        missing_non_ccache=missing_non_ccache,
        skipped_exact_hit=tuple(exact_hit_presets),
    )


def plan_budget(
    *,
    repo: str,
    ref: str,
    event: str,
    sha: str,
    token: str,
    cpp_hash: str = "",
    run_number: int = 0,
    msys2_pkg_hashes: dict[str, str] | None = None,
    msys2_lock_hashes: dict[str, str] | None = None,
    msys2_config: Path = ci_msys2.CONFIG,
    ccache_config: Path | None = None,
    msys2_env_id: str = "",
    api_base: str = "https://api.github.com",
    budget_bytes: int = DEFAULT_BUDGET_BYTES,
    safety_margin_bytes: int = DEFAULT_SAFETY_MARGIN_BYTES,
    stale_check_remote: str = "origin",
    remote_main_sha: str | None = None,
    timeout_seconds: float = DEFAULT_HTTP_TIMEOUT_SECONDS,
    now_epoch: float | None = None,
    http_get: HttpGetter = _default_http_get_json,
    resolve_remote_sha_fn: Callable[[str, float], str | None] = resolve_remote_main_sha,
) -> BudgetPlan:
    """Full `plan-budget` decision pipeline (fail-closed on save, never raises)."""
    if ref != "refs/heads/main" or event not in ("push", "workflow_dispatch"):
        return BudgetPlan(reason="non-main-or-pr")

    expected_sha = remote_main_sha if remote_main_sha is not None else resolve_remote_sha_fn(stale_check_remote, timeout_seconds)
    if not expected_sha:
        return BudgetPlan(reason="stale-check-failed")
    if not sha or sha.strip().lower() != expected_sha.strip().lower():
        return BudgetPlan(reason="stale-sha")
    if not token or not repo:
        print("ci_cache_policy: warning: missing GITHUB_TOKEN or repository; disabling cache saves", file=sys.stderr)
        return BudgetPlan(reason="missing-token")

    ccache_source = "cache"
    if ccache_config is not None:
        from ci_ccache_oci import read_config
        try:
            ccache_source = read_config(ccache_config)["ccache_source"]
        except (OSError, ValueError, KeyError, TypeError):
            return BudgetPlan(reason="invalid-ccache-config")
    try:
        config = ci_msys2.read_config(msys2_config)
    except (OSError, ValueError, KeyError, TypeError):
        return BudgetPlan(reason="invalid-msys2-config")
    if config["ci_source"] == "lockfile":
        if not re.fullmatch(r"[a-f0-9]{16}", msys2_env_id):
            return BudgetPlan(reason="missing-msys2-env-id")
        if (
            not msys2_lock_hashes
            or set(msys2_lock_hashes) != set(MSYS2_VARIANT_ORDER)
            or not all(re.fullmatch(r"[0-9a-f]{64}", v.lower()) for v in msys2_lock_hashes.values())
        ):
            return BudgetPlan(reason="missing-msys2-lock-hashes")
    elif msys2_env_id or msys2_lock_hashes:
        return BudgetPlan(reason="unexpected-msys2-env-id")

    caches, caches_status = fetch_all_caches(api_base=api_base, repo=repo, token=token, timeout_seconds=timeout_seconds, http_get=http_get)
    if caches is None:
        return BudgetPlan(reason=caches_status)

    usage, usage_status = fetch_cache_usage(api_base=api_base, repo=repo, token=token, timeout_seconds=timeout_seconds, http_get=http_get)
    if usage is None:
        return BudgetPlan(reason=usage_status)

    budget_bytes = min(budget_bytes, config["cache_limit_bytes"])
    safety_margin_bytes = max(safety_margin_bytes, config["cache_headroom_bytes"])

    return compute_budget_plan(
        caches=caches,
        usage_bytes=usage[0],
        usage_count=usage[1],
        now_epoch=time.time() if now_epoch is None else now_epoch,
        cpp_hash=cpp_hash,
        run_number=run_number,
        msys2_pkg_hashes=msys2_pkg_hashes,
        msys2_lock_hashes=msys2_lock_hashes,
        msys2_env_id=msys2_env_id,
        ccache_source=ccache_source,
        budget_bytes=budget_bytes,
        safety_margin_bytes=safety_margin_bytes,
    )


# --- Per-job prune & save gate (`prune-and-decide`) -----------------------------------------------------------------


def _parse_allow_map(raw_json: str) -> dict[str, int]:
    if not raw_json or not raw_json.strip():
        return {}
    try:
        parsed = json.loads(raw_json)
    except ValueError as exc:
        print(f"ci_cache_policy: warning: invalid allow_json ({exc}); treating as empty", file=sys.stderr)
        return {}
    if not isinstance(parsed, dict):
        print("ci_cache_policy: warning: allow_json must be a JSON object; treating as empty", file=sys.stderr)
        return {}
    return {k: v for k, v in parsed.items() if isinstance(k, str) and _is_bounded_int(v) and v > 0}


def _parse_ages_map(raw_json: str) -> dict[str, float]:
    if not raw_json or not raw_json.strip():
        return {}
    try:
        parsed = json.loads(raw_json)
    except ValueError:
        return {}
    if not isinstance(parsed, dict):
        return {}
    return {
        k: float(v)
        for k, v in parsed.items()
        if isinstance(k, str) and isinstance(v, (int, float)) and not isinstance(v, bool) and v >= 0
    }


def prune_and_decide(
    *,
    preset: str,
    ccache_dir: Path,
    ref: str = "refs/heads/main",
    allow_json: str = "{}",
    cache_ages_json: str = "{}",
    cache_age_days: float | None = None,
    matched_key: str = "",
    exact_hit: bool = False,
    build_start_epoch: int = 0,
    ctest_filter: str = "",
    min_misses: int = DEFAULT_MIN_MISSES,
    max_misses_threshold: int = DEFAULT_MAX_MISSES_THRESHOLD,
    miss_rate_pct: float = DEFAULT_MISS_RATE_PCT,
    refresh_age_days: float = DEFAULT_REFRESH_AGE_DAYS,
    margin_seconds: int = DEFAULT_MARGIN_SECONDS,
    min_age_seconds: int = DEFAULT_MIN_AGE_SECONDS,
    ccache_bin: str = "ccache",
    measure_zstd: bool = True,
    tar_bin: str | None = None,
    zstd_bin: str | None = None,
    now_epoch: int | None = None,
    env: dict[str, str] | None = None,
) -> PruneDecision:
    """Measure pre-prune size, prune unfiltered local cache, measure post-prune sizes, and decide save."""
    now_int = int(time.time()) if now_epoch is None else int(now_epoch)
    effective_env = dict(os.environ) if env is None else dict(env)
    if str(ccache_dir):
        effective_env["CCACHE_DIR"] = str(ccache_dir)

    pre_prune_bytes = dir_size_bytes(ccache_dir)
    stats = read_ccache_stats(ccache_bin=ccache_bin, env=effective_env)
    hits = stats.hits if stats is not None else 0
    misses = stats.misses if stats is not None else 0
    cacheable = stats.cacheable if stats is not None else 0
    threshold = compute_threshold(cacheable, min_misses, max_misses_threshold, miss_rate_pct)

    max_save_bytes = _parse_allow_map(allow_json).get(preset, 0)
    resolved_age_days = cache_age_days if cache_age_days is not None else _parse_ages_map(cache_ages_json).get(preset)

    if ctest_filter.strip():
        return PruneDecision(preset, False, "filtered-build", hits, misses, cacheable, threshold, "none", pre_prune_bytes, pre_prune_bytes, -1, max_save_bytes)

    planned_age = compute_evict_age(
        build_start_epoch=build_start_epoch,
        now_epoch=now_int,
        ctest_filter="",
        margin_seconds=margin_seconds,
        min_age_seconds=min_age_seconds,
    )
    evict_age = run_ccache_prune(ccache_bin=ccache_bin, evict_age=planned_age, env=effective_env)
    post_prune_bytes = dir_size_bytes(ccache_dir)
    post_prune_zstd_bytes = measure_zstd_tar_bytes(ccache_dir, tar_bin=tar_bin, zstd_bin=zstd_bin) if measure_zstd else -1

    should_save = False
    if ref != "refs/heads/main":
        reason = "non-main-ref"
    elif exact_hit:
        reason = "exact-hit"
    elif max_save_bytes <= 0:
        reason = "budget-not-allowed"
    elif stats is None:
        print(f"ci_cache_policy: warning: unable to read ccache stats for {preset}; skipping save", file=sys.stderr)
        reason = "stats-unavailable"
    elif cacheable == 0:
        reason = "no-compilations"
    else:
        candidate: str | None = None
        if not matched_key.strip():
            candidate = "cold-restore"
        elif misses >= threshold:
            candidate = "miss-threshold"
        elif resolved_age_days is not None and resolved_age_days >= refresh_age_days:
            candidate = "stale-refresh"
        else:
            reason = "below-threshold"

        if candidate is not None:
            effective_size = post_prune_zstd_bytes if post_prune_zstd_bytes >= 0 else post_prune_bytes
            if effective_size > max_save_bytes:
                print(
                    f"ci_cache_policy: warning: {preset} pruned cache size ({effective_size} B) exceeds "
                    f"budget cap ({max_save_bytes} B); skipping save",
                    file=sys.stderr,
                )
                reason = "size-cap-exceeded"
            else:
                should_save, reason = True, candidate

    return PruneDecision(
        preset, should_save, reason, hits, misses, cacheable, threshold, evict_age,
        pre_prune_bytes, post_prune_bytes, post_prune_zstd_bytes, max_save_bytes,
    )


def check_dir_budget(
    *,
    label: str,
    target_dir: Path,
    max_bytes: int,
    measure_zstd: bool = True,
    tar_bin: str | None = None,
    zstd_bin: str | None = None,
) -> DirBudgetDecision:
    """Measure directory compressed (or raw fallback) size and enforce `<= max_bytes`."""
    if max_bytes <= 0:
        return DirBudgetDecision(label, False, "budget-not-allowed", 0, -1, 0, max(0, max_bytes))
    if not target_dir.exists():
        print(f"ci_cache_policy: warning: {label} directory missing ({target_dir}); skipping save", file=sys.stderr)
        return DirBudgetDecision(label, False, "dir-missing", 0, -1, 0, max_bytes)
    raw_bytes = dir_size_bytes(target_dir)
    zstd_bytes = measure_zstd_tar_bytes(target_dir, tar_bin=tar_bin, zstd_bin=zstd_bin) if measure_zstd else -1
    effective_bytes = zstd_bytes if zstd_bytes >= 0 else raw_bytes
    if effective_bytes > max_bytes:
        print(
            f"ci_cache_policy: warning: {label} cache size ({effective_bytes} B) exceeds "
            f"budget cap ({max_bytes} B); skipping save",
            file=sys.stderr,
        )
        return DirBudgetDecision(label, False, "size-cap-exceeded", raw_bytes, zstd_bytes, effective_bytes, max_bytes)
    return DirBudgetDecision(label, True, "within-budget", raw_bytes, zstd_bytes, effective_bytes, max_bytes)


# --- CLI entrypoint -------------------------------------------------------------------------------------------------


def _cmd_plan_budget(args: argparse.Namespace) -> int:
    plan = plan_budget(
        repo=args.repo,
        ref=args.ref,
        event=args.event,
        sha=args.sha,
        token=os.environ.get(args.token_env, ""),
        cpp_hash=args.cpp_hash,
        run_number=args.run_number,
        msys2_pkg_hashes=args.msys2_pkg_hashes,
        msys2_lock_hashes=args.msys2_lock_hashes,
        msys2_config=args.msys2_config,
        ccache_config=args.ccache_config,
        msys2_env_id=args.msys2_env_id,
        api_base=args.api_base,
        budget_bytes=args.budget_bytes,
        safety_margin_bytes=args.safety_margin_bytes,
        stale_check_remote=args.stale_check_remote,
        remote_main_sha=args.remote_main_sha,
        timeout_seconds=args.timeout_seconds,
    )
    allow_json = json.dumps(plan.allow_map, separators=(",", ":"), sort_keys=True)
    msys2_allow_json = json.dumps(plan.msys2_allow_map, separators=(",", ":"), sort_keys=True)
    ages_json = json.dumps(plan.cache_ages_days, separators=(",", ":"), sort_keys=True)
    msys2_rel = "true" if plan.msys2_allow_release else "false"
    msys2_ctrl = "true" if plan.msys2_allow_control else "false"
    write_github_outputs(
        args.github_output,
        {
            "allow_json": allow_json,
            "msys2_allow_json": msys2_allow_json,
            "msys2_allow_release": msys2_rel,
            "msys2_allow_control": msys2_ctrl,
            "msys2_max_release": plan.msys2_max_release,
            "msys2_max_control": plan.msys2_max_control,
            "cache_ages_json": ages_json,
            "reason": plan.reason,
            "current_used_bytes": plan.current_used_bytes,
            "remaining_budget_bytes": plan.remaining_budget_bytes,
            "dynamic_reserve_bytes": plan.dynamic_reserve_bytes,
            "allowed_count": len(plan.allow_map),
        },
    )
    print(
        f"ci-cache-budget: reason={plan.reason} used={plan.current_used_bytes} "
        f"remaining={plan.remaining_budget_bytes} dynamic_reserve={plan.dynamic_reserve_bytes} "
        f"allowed={len(plan.allow_map)} exact_hit_tier3={len(plan.skipped_exact_hit)} "
        f"msys2_release={msys2_rel}({plan.msys2_max_release}) "
        f"msys2_control={msys2_ctrl}({plan.msys2_max_control}) "
        f"allow_json={allow_json} msys2_allow_json={msys2_allow_json}"
    )
    if args.step_summary:
        append_step_summary(
            args.step_summary,
            "### Compiler cache budget\n\n"
            f"- Decision: `{plan.reason}` (used `{_format_mb(plan.current_used_bytes)}`, "
            f"remaining `{_format_mb(plan.remaining_budget_bytes, allow_negative=True)}`, "
            f"dynamic reserve `{_format_mb(plan.dynamic_reserve_bytes)}`, "
            f"exact-hit Tier 3 `{len(plan.skipped_exact_hit)}`)\n"
            f"- Allowed ccache ({len(plan.allow_map)}): `{allow_json}`\n"
            f"- Allowed MSYS2: `release={msys2_rel}` (`{plan.msys2_max_release}` B), "
            f"`control={msys2_ctrl}` (`{plan.msys2_max_control}` B)\n",
        )
    return 0


def _cmd_check_dir_budget(args: argparse.Namespace) -> int:
    decision = check_dir_budget(
        label=args.label,
        target_dir=Path(args.dir),
        max_bytes=args.max_bytes,
        measure_zstd=not args.no_measure_zstd,
    )
    should_save_str = "true" if decision.should_save else "false"
    write_github_outputs(
        args.github_output,
        {
            "should_save": should_save_str,
            "reason": decision.reason,
            "raw_bytes": decision.raw_bytes,
            "zstd_bytes": decision.zstd_bytes,
            "effective_bytes": decision.effective_bytes,
            "max_bytes": decision.max_bytes,
        },
    )
    print(
        f"dir-budget[{decision.label}]: should_save={should_save_str} reason={decision.reason} "
        f"raw_bytes={decision.raw_bytes} zstd_bytes={decision.zstd_bytes} "
        f"effective_bytes={decision.effective_bytes} max_bytes={decision.max_bytes}"
    )
    if args.step_summary:
        append_step_summary(
            args.step_summary,
            f"### Directory cache budget (`{decision.label}`)\n\n"
            f"- Save: `{should_save_str}` (`{decision.reason}`), raw `{_format_mb(decision.raw_bytes)}`, "
            f"est. zstd `{_format_mb(decision.zstd_bytes)}`, effective `{_format_mb(decision.effective_bytes)}`, "
            f"cap `{_format_mb(decision.max_bytes)}`\n",
        )
    return 0


def _cmd_prune_and_decide(args: argparse.Namespace) -> int:
    decision = prune_and_decide(
        preset=args.preset,
        ccache_dir=Path(args.ccache_dir or os.environ.get("CCACHE_DIR", ".ccache")),
        ref=args.ref,
        allow_json=args.allow_json,
        cache_ages_json=args.cache_ages_json,
        cache_age_days=args.cache_age_days,
        matched_key=args.matched_key,
        exact_hit=args.exact_hit,
        build_start_epoch=args.build_start_epoch,
        ctest_filter=args.ctest_filter,
        min_misses=args.min_misses,
        max_misses_threshold=args.max_misses_threshold,
        miss_rate_pct=args.miss_rate_pct,
        refresh_age_days=args.refresh_age_days,
        margin_seconds=args.margin_seconds,
        min_age_seconds=args.min_age_seconds,
        ccache_bin=args.ccache_bin,
        measure_zstd=not args.no_measure_zstd,
    )
    should_save_str = "true" if decision.should_save else "false"
    write_github_outputs(
        args.github_output,
        {
            "should_save": should_save_str,
            "reason": decision.reason,
            "hits": decision.hits,
            "misses": decision.misses,
            "cacheable": decision.cacheable,
            "threshold": decision.threshold,
            "evict_age": decision.evict_age,
            "pre_prune_bytes": decision.pre_prune_bytes,
            "post_prune_bytes": decision.post_prune_bytes,
            "post_prune_zstd_bytes": decision.post_prune_zstd_bytes,
            "max_save_bytes": decision.max_save_bytes,
        },
    )
    print(
        f"ccache-policy[{decision.preset}]: should_save={should_save_str} reason={decision.reason} "
        f"hits={decision.hits} misses={decision.misses} cacheable={decision.cacheable} "
        f"threshold={decision.threshold} evict_age={decision.evict_age} "
        f"pre_prune_bytes={decision.pre_prune_bytes} post_prune_bytes={decision.post_prune_bytes} "
        f"post_prune_zstd_bytes={decision.post_prune_zstd_bytes} max_save_bytes={decision.max_save_bytes}"
    )
    if args.step_summary:
        cap_label = _format_mb(decision.max_save_bytes) if decision.max_save_bytes > 0 else "none"
        append_step_summary(
            args.step_summary,
            f"### Compiler cache policy (`{decision.preset}`)\n\n"
            "| Save | Reason | Hits / Misses (Threshold) | Evict age | Pre-prune | Post-prune | Est. zstd | Budget cap |\n"
            "| --- | --- | --- | --- | --- | --- | --- | --- |\n"
            f"| `{should_save_str}` | `{decision.reason}` | `{decision.hits}` / `{decision.misses}` (`{decision.threshold}`) | "
            f"`{decision.evict_age}` | `{_format_mb(decision.pre_prune_bytes)}` | `{_format_mb(decision.post_prune_bytes)}` | "
            f"`{_format_mb(decision.post_prune_zstd_bytes)}` | `{cap_label}` |\n",
        )
    return 0


def _env_int(name: str, default: int = 0) -> int:
    try:
        return int(os.environ.get(name, "").strip())
    except ValueError:
        return default


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="scripts/ci_cache_policy.py",
        description="Plan Actions cache save budget and prune/gate per-preset ccache uploads.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_plan = sub.add_parser("plan-budget", help="Compute deterministic preset + MSYS2 save allowlists.")
    p_plan.add_argument("--repo", default=os.environ.get("GITHUB_REPOSITORY", ""), help="GitHub owner/repo")
    p_plan.add_argument("--ref", default=os.environ.get("GITHUB_REF", ""), help="Git ref (e.g. refs/heads/main)")
    p_plan.add_argument("--event", default=os.environ.get("GITHUB_EVENT_NAME", ""), help="GitHub event name")
    p_plan.add_argument("--sha", default=os.environ.get("GITHUB_SHA", ""), help="Current commit SHA")
    p_plan.add_argument(
        "--cpp-hash",
        default="",
        help="Current C++ build input hash (demote exact-hit presets to Tier 3 behind Tier 2 with Weyl leader rotation)",
    )
    p_plan.add_argument("--run-number", type=int, default=_env_int("GITHUB_RUN_NUMBER", 0), help="Actions run number")
    p_plan.add_argument("--ccache-config", type=Path, help="Optional compiler cache source settings")
    p_plan.add_argument("--msys2-config", type=Path, default=ci_msys2.CONFIG, help="MSYS2 lockfile settings")
    p_plan.add_argument("--msys2-env-id", default="", help="Adopted lockfile pair ID, empty in legacy cache mode")
    p_plan.add_argument(
        "--msys2-pkg-hashes",
        type=parse_msys2_pkg_hashes,
        default=dict(MSYS2_DEFAULT_PKG_HASHES),
        help="MSYS2 package hashes as release=<hex12>,control=<hex12>",
    )
    p_plan.add_argument(
        "--msys2-lock-hashes",
        type=parse_msys2_lock_hashes,
        default=None,
        help="MSYS2 lockfile hashes as release=<hex64>,control=<hex64>",
    )
    p_plan.add_argument("--token-env", default="GITHUB_TOKEN", help="Env var holding read-only GitHub token")
    p_plan.add_argument("--api-base", default="https://api.github.com", help="GitHub REST API base URL")
    p_plan.add_argument("--budget-bytes", type=int, default=DEFAULT_BUDGET_BYTES, help="Total cache budget in bytes")
    p_plan.add_argument("--safety-margin-bytes", type=int, default=DEFAULT_SAFETY_MARGIN_BYTES, help="Safety headroom in bytes")
    p_plan.add_argument("--stale-check-remote", default="origin", help="Git remote for refs/heads/main check")
    p_plan.add_argument("--remote-main-sha", default=None, help="Override remote main SHA (for tests)")
    p_plan.add_argument("--timeout-seconds", type=float, default=DEFAULT_HTTP_TIMEOUT_SECONDS, help="HTTP/git timeout")
    p_plan.add_argument("--github-output", default="", help="Path to GITHUB_OUTPUT file")
    p_plan.add_argument("--step-summary", default="", help="Path to GITHUB_STEP_SUMMARY file")
    p_plan.set_defaults(func=_cmd_plan_budget)

    p_prune = sub.add_parser("prune-and-decide", help="Measure/prune local ccache directory and decide whether to upload it.")
    p_prune.add_argument("--preset", required=True, help="CI preset / ccache lineage name")
    p_prune.add_argument("--ccache-dir", default="", help="Path to ccache directory (defaults to CCACHE_DIR or .ccache)")
    p_prune.add_argument("--ref", default=os.environ.get("GITHUB_REF", "refs/heads/main"), help="Git ref")
    p_prune.add_argument("--allow-json", default="{}", help="JSON map of preset -> max_save_bytes from plan-budget")
    p_prune.add_argument("--cache-ages-json", default="{}", help="JSON map of preset -> age_days from plan-budget")
    p_prune.add_argument("--cache-age-days", type=float, default=None, help="Explicit age of restored cache in days")
    p_prune.add_argument("--matched-key", default="", help="Restored cache key (empty on cold restore)")
    p_prune.add_argument("--exact-hit", type=parse_bool_flag, default=False, help="Whether restore was an exact hit")
    p_prune.add_argument("--build-start-epoch", type=int, default=0, help="Unix epoch when build started")
    p_prune.add_argument("--ctest-filter", default="", help="Non-empty when build/test was filtered")
    p_prune.add_argument("--github-output", default="", help="Path to GITHUB_OUTPUT file")
    p_prune.add_argument("--step-summary", default="", help="Path to GITHUB_STEP_SUMMARY file")
    p_prune.add_argument("--min-misses", type=int, default=DEFAULT_MIN_MISSES, help="Minimum miss threshold")
    p_prune.add_argument("--max-misses-threshold", type=int, default=DEFAULT_MAX_MISSES_THRESHOLD, help="Upper cap on miss threshold")
    p_prune.add_argument("--miss-rate-pct", type=float, default=DEFAULT_MISS_RATE_PCT, help="Miss percentage threshold")
    p_prune.add_argument("--refresh-age-days", type=float, default=DEFAULT_REFRESH_AGE_DAYS, help="Age-based refresh threshold in days")
    p_prune.add_argument("--margin-seconds", type=int, default=DEFAULT_MARGIN_SECONDS, help="Evict age safety margin in seconds")
    p_prune.add_argument("--min-age-seconds", type=int, default=DEFAULT_MIN_AGE_SECONDS, help="Minimum evict age in seconds")
    p_prune.add_argument("--ccache-bin", default="ccache", help="Path to ccache executable")
    p_prune.add_argument("--no-measure-zstd", action="store_true", help="Skip tar+zstd archive size estimation")
    p_prune.set_defaults(func=_cmd_prune_and_decide)

    p_dir = sub.add_parser("check-dir-budget", help="Measure directory archive size and gate upload against max bytes.")
    p_dir.add_argument("--label", required=True, help="Logical cache label (e.g. msys2-release)")
    p_dir.add_argument("--dir", required=True, help="Directory to measure before upload")
    p_dir.add_argument("--max-bytes", type=int, required=True, help="Maximum permitted size in bytes (0 denies)")
    p_dir.add_argument("--github-output", default="", help="Path to GITHUB_OUTPUT file")
    p_dir.add_argument("--step-summary", default="", help="Path to GITHUB_STEP_SUMMARY file")
    p_dir.add_argument("--no-measure-zstd", action="store_true", help="Skip tar+zstd archive size estimation")
    p_dir.set_defaults(func=_cmd_check_dir_budget)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    sys.exit(main())
