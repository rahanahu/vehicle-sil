#!/usr/bin/env python3
"""GitHub Actions compiler cache budget planner, local pruner, and save gate.

Used by `.github/workflows/ci.yml` to keep repository Actions cache usage below
the 10 GB eviction boundary without deleting caches or adding write permissions:

  scripts/ci_cache_policy.py plan-budget ...
      Runs once in `changes` (job-scoped `actions: read`). On current-HEAD
      `refs/heads/main` `push` / `workflow_dispatch` runs, reads all pages of
      `/actions/caches` and `/actions/cache/usage`, deducts dynamic reserves
      only for missing `main` non-ccache entries, excludes presets that already
      have an exact-hit `-{cpp_hash}` on `main`, and packs eligible presets
      (Tier 1: unsaved cold recovery, Windows first; Tier 2: existing caches
      rotated by `run_number` over oldest-first order) into `preset -> max_save_bytes`.
      Fails closed (`{}`) on API errors, truncation, usage mismatch, stale SHA,
      or over-budget without failing CI.

  scripts/ci_cache_policy.py prune-and-decide ...
      Runs in all 9 ccache lineages after a successful build. Measures pre-prune
      `.ccache` size, prunes stale objects on unfiltered builds (`--evict-older-than`
      + `ccache -c` with safe fallback), measures post-prune raw and estimated
      zstd tar sizes (even when upload is skipped), and gates `actions/cache/save`
      on ref, budget allowlist, miss/age threshold, and per-preset size cap.

Requires Python 3.11+ (standard library only, `python -S` safe).
"""

from __future__ import annotations

import argparse
from dataclasses import dataclass, field
from datetime import datetime, timezone
from decimal import Decimal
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

DEFAULT_BUDGET_BYTES = 10_000_000_000  # Conservative decimal 10 GB
DEFAULT_SAFETY_MARGIN_BYTES = 250_000_000  # 250 MB headroom
DEFAULT_MIN_MISSES = 20
DEFAULT_MAX_MISSES_THRESHOLD = 60
DEFAULT_MISS_RATE_PCT = 5.0
DEFAULT_REFRESH_AGE_DAYS = 5.0
DEFAULT_MARGIN_SECONDS = 120
DEFAULT_MIN_AGE_SECONDS = 600
DEFAULT_HTTP_TIMEOUT_SECONDS = 20.0
MAX_CACHE_PAGES = 100

# All 9 ccache lineages in `.github/workflows/ci.yml`:
#   preset -> (default_estimate_bytes, hard_cap_bytes, is_windows)
PRESET_SPECS: dict[str, tuple[int, int, bool]] = {
    "windows-mingw-release": (650_000_000, 800_000_000, True),
    "windows-mingw-control": (500_000_000, 600_000_000, True),
    "linux-gcc-control": (1_200_000_000, 2_000_000_000, False),
    "linux-clang-asan": (700_000_000, 1_000_000_000, False),
    "linux-clang-tsan": (700_000_000, 1_000_000_000, False),
    "linux-gcc-debug": (600_000_000, 800_000_000, False),
    "linux-gcc-release": (550_000_000, 700_000_000, False),
    "linux-gcc-static": (350_000_000, 400_000_000, False),
    "linux-oldest-cmake": (350_000_000, 400_000_000, False),
}
PRESET_ORDER: tuple[str, ...] = tuple(PRESET_SPECS.keys())

# Critical non-ccache caches on `refs/heads/main`. Only entries currently absent
# from `refs/heads/main` are reserved dynamically so steady-state runs do not lock out.
NON_CCACHE_RESERVES: tuple[tuple[str, tuple[str, ...], int], ...] = (
    ("msys64", ("msys64-",), 1_450_000_000),
    ("node-modules", ("node-modules-",), 250_000_000),
    ("workbench-node-modules", ("workbench-node-modules-",), 180_000_000),
    ("consumer-fixtures", ("consumer-fixtures-",), 180_000_000),
    ("apt-pw", ("apt-pw-",), 150_000_000),
    ("apt-grpc", ("apt-grpc-",), 100_000_000),
    ("apt-linux-tools", ("apt-linux-tools-",), 60_000_000),
    ("grpc-src", ("grpc-src-",), 150_000_000),
    ("cmake-3.21.7", ("cmake-3.21.7-", "cmake-"), 50_000_000),
    ("setup-uv", ("setup-uv-",), 250_000_000),
)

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
    cache_ages_days: dict[str, float] = field(default_factory=dict)
    current_used_bytes: int = 0
    remaining_budget_bytes: int = 0
    dynamic_reserve_bytes: int = 0
    missing_non_ccache: tuple[str, ...] = ()
    skipped_exact_hit: tuple[str, ...] = ()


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


def parse_iso_timestamp(raw: str) -> float | None:
    """Parse an ISO-8601 UTC timestamp (including 7-digit fractional seconds) to Unix epoch."""
    text = raw.strip()
    if not text:
        return None
    normalized = re.sub(r"\.(\d{6})\d+(?=[Zz+-]|$)", r".\1", text)
    if normalized.endswith(("Z", "z")):
        normalized = normalized[:-1] + "+00:00"
    try:
        dt = datetime.fromisoformat(normalized)
    except ValueError:
        return None
    return (dt.replace(tzinfo=timezone.utc) if dt.tzinfo is None else dt).timestamp()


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

    # ccache 3.x format
    m3_dir = re.search(r"^\s*cache hit \(direct\)\s+(\d+)\b", text, re.M)
    m3_pre = re.search(r"^\s*cache hit \(preprocessed\)\s+(\d+)\b", text, re.M)
    m3_miss = re.search(r"^\s*cache miss\s+(\d+)\b", text, re.M)
    if m3_dir and m3_pre and m3_miss:
        return CcacheStats(int(m3_dir.group(1)), int(m3_pre.group(1)), int(m3_miss.group(1)), cache_size_kib, max_cache_size_kib, "human-s-v3")

    # ccache 4.x format: parse counters before "Local/Remote storage:" section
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

    # ccache 4.x omits "Cacheable calls" when 0 compilations occurred.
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


def _is_nonneg_int(val: Any) -> bool:
    return isinstance(val, int) and not isinstance(val, bool) and val >= 0


def _validate_cache_entry(entry: Any) -> dict[str, Any] | None:
    if not isinstance(entry, dict):
        return None
    if (
        not _is_nonneg_int(entry.get("id"))
        or not isinstance(entry.get("key"), str)
        or not isinstance(entry.get("ref"), str)
        or not _is_nonneg_int(entry.get("size_in_bytes"))
        or not isinstance(entry.get("created_at"), str)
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
    """Fetch every page of `GET /repos/{repo}/actions/caches` across all refs."""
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
        if not _is_nonneg_int(total_count) or not isinstance(items, list):
            print(f"ci_cache_policy: warning: invalid payload from {url}", file=sys.stderr)
            return None, "api-invalid-payload"

        expected_total = total_count if expected_total is None else min(expected_total, total_count)
        for raw_entry in items:
            validated = _validate_cache_entry(raw_entry)
            if validated is None:
                print(f"ci_cache_policy: warning: invalid cache entry from {url}", file=sys.stderr)
                return None, "api-invalid-payload"
            by_id[validated["id"]] = validated

        if not items or len(by_id) >= expected_total or len(items) < 100:
            break

    if expected_total is None:
        return None, "api-error"
    if len(by_id) < expected_total:
        print(f"ci_cache_policy: warning: incomplete cache pagination ({len(by_id)} < {expected_total})", file=sys.stderr)
        return None, "api-incomplete-pages"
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
    if not _is_nonneg_int(size) or not _is_nonneg_int(count):
        print(f"ci_cache_policy: warning: invalid payload from {url}", file=sys.stderr)
        return None, "api-usage-error"
    return (size, count), "ok"


def compute_budget_plan(
    *,
    caches: list[dict[str, Any]],
    usage_bytes: int,
    usage_count: int,
    now_epoch: float,
    cpp_hash: str = "",
    run_number: int = 0,
    budget_bytes: int = DEFAULT_BUDGET_BYTES,
    safety_margin_bytes: int = DEFAULT_SAFETY_MARGIN_BYTES,
) -> BudgetPlan:
    """Compute deterministic preset save allowlist from observed caches and usage."""
    listed_bytes = sum(int(c["size_in_bytes"]) for c in caches)
    listed_count = len(caches)
    max_observed = max(listed_bytes, usage_bytes)
    allowed_drift = max(500_000_000, int(max_observed * 0.15))

    if (
        (usage_count > 0 and listed_count == 0)
        or (listed_count > 0 and usage_count == 0 and listed_bytes > 100_000_000)
        or abs(listed_bytes - usage_bytes) > allowed_drift
    ):
        print(
            f"ci_cache_policy: warning: cache API mismatch (listed={listed_count}/{listed_bytes}, "
            f"usage={usage_count}/{usage_bytes})",
            file=sys.stderr,
        )
        return BudgetPlan(reason="api-usage-mismatch", current_used_bytes=max_observed)

    main_caches = [c for c in caches if c.get("ref") == "refs/heads/main"]
    main_keys = [str(c.get("key", "")) for c in main_caches]

    dynamic_reserve = 0
    missing_non_ccache: list[str] = []
    for name, prefixes, est_bytes in NON_CCACHE_RESERVES:
        if not any(k.startswith(prefixes) for k in main_keys):
            dynamic_reserve += est_bytes
            missing_non_ccache.append(name)

    remaining_budget = budget_bytes - max_observed - dynamic_reserve - safety_margin_bytes
    tier1_unsaved: list[tuple[tuple[int, int], str, int]] = []
    tier2_existing: list[tuple[tuple[float, int], str, int]] = []
    cache_ages_days: dict[str, float] = {}
    skipped_exact_hit: list[str] = []

    for idx, preset in enumerate(PRESET_ORDER):
        default_est, hard_cap, is_windows = PRESET_SPECS[preset]
        entries = [c for c in main_caches if str(c.get("key", "")).startswith(f"ccache-{preset}-")]
        if entries:
            newest = max(entries, key=lambda e: parse_iso_timestamp(str(e.get("created_at", ""))) or 0.0)
            newest_ts = parse_iso_timestamp(str(newest.get("created_at", ""))) or 0.0
            cache_ages_days[preset] = round(max(0.0, (now_epoch - newest_ts) / 86400.0) if newest_ts > 0 else 0.0, 2)
            if cpp_hash and any(str(e.get("key", "")).endswith(f"-{cpp_hash}") for e in entries):
                skipped_exact_hit.append(preset)
                continue
            existing_size = int(newest["size_in_bytes"])
            est_bytes = min(hard_cap, max(existing_size + 50_000_000, int(existing_size * 1.15))) if existing_size > 0 else default_est
            tier2_existing.append(((newest_ts, idx), preset, est_bytes))
        else:
            tier1_unsaved.append(((0 if is_windows else 1, idx), preset, default_est))

    if remaining_budget <= 0:
        return BudgetPlan(
            reason="over-budget",
            cache_ages_days=cache_ages_days,
            current_used_bytes=max_observed,
            remaining_budget_bytes=remaining_budget,
            dynamic_reserve_bytes=dynamic_reserve,
            missing_non_ccache=tuple(missing_non_ccache),
            skipped_exact_hit=tuple(skipped_exact_hit),
        )

    tier1_unsaved.sort(key=lambda item: item[0])
    tier2_existing.sort(key=lambda item: item[0])
    offset = max(0, int(run_number)) % len(tier2_existing) if tier2_existing else 0
    ordered = [(p, est) for _, p, est in tier1_unsaved] + [
        (p, est) for _, p, est in (tier2_existing[offset:] + tier2_existing[:offset])
    ]

    allow_map: dict[str, int] = {}
    left = remaining_budget
    for preset, est_bytes in ordered:
        if est_bytes <= left:
            allow_map[preset] = est_bytes
            left -= est_bytes

    reason = "ok" if allow_map else ("all-exact-hit" if not ordered else "budget-too-small")
    return BudgetPlan(
        reason=reason,
        allow_map=allow_map,
        cache_ages_days=cache_ages_days,
        current_used_bytes=max_observed,
        remaining_budget_bytes=remaining_budget,
        dynamic_reserve_bytes=dynamic_reserve,
        missing_non_ccache=tuple(missing_non_ccache),
        skipped_exact_hit=tuple(skipped_exact_hit),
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

    caches, caches_status = fetch_all_caches(api_base=api_base, repo=repo, token=token, timeout_seconds=timeout_seconds, http_get=http_get)
    if caches is None:
        return BudgetPlan(reason=caches_status)

    usage, usage_status = fetch_cache_usage(api_base=api_base, repo=repo, token=token, timeout_seconds=timeout_seconds, http_get=http_get)
    if usage is None:
        return BudgetPlan(reason=usage_status)

    return compute_budget_plan(
        caches=caches,
        usage_bytes=usage[0],
        usage_count=usage[1],
        now_epoch=time.time() if now_epoch is None else now_epoch,
        cpp_hash=cpp_hash,
        run_number=run_number,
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
    return {k: v for k, v in parsed.items() if isinstance(k, str) and _is_nonneg_int(v) and v > 0}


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
        api_base=args.api_base,
        budget_bytes=args.budget_bytes,
        safety_margin_bytes=args.safety_margin_bytes,
        stale_check_remote=args.stale_check_remote,
        remote_main_sha=args.remote_main_sha,
        timeout_seconds=args.timeout_seconds,
    )
    allow_json = json.dumps(plan.allow_map, separators=(",", ":"), sort_keys=True)
    ages_json = json.dumps(plan.cache_ages_days, separators=(",", ":"), sort_keys=True)
    write_github_outputs(
        args.github_output,
        {
            "allow_json": allow_json,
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
        f"allowed={len(plan.allow_map)} exact_hit_skipped={len(plan.skipped_exact_hit)} "
        f"allow_json={allow_json}"
    )
    if args.step_summary:
        append_step_summary(
            args.step_summary,
            "### Compiler cache budget\n\n"
            f"- Decision: `{plan.reason}` (used `{_format_mb(plan.current_used_bytes)}`, "
            f"remaining `{_format_mb(plan.remaining_budget_bytes, allow_negative=True)}`, "
            f"dynamic reserve `{_format_mb(plan.dynamic_reserve_bytes)}`, "
            f"exact-hit skipped `{len(plan.skipped_exact_hit)}`)\n"
            f"- Allowed presets ({len(plan.allow_map)}): `{allow_json}`\n",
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

    p_plan = sub.add_parser("plan-budget", help="Compute deterministic preset save allowlist from Actions cache API.")
    p_plan.add_argument("--repo", default=os.environ.get("GITHUB_REPOSITORY", ""), help="GitHub owner/repo")
    p_plan.add_argument("--ref", default=os.environ.get("GITHUB_REF", ""), help="Git ref (e.g. refs/heads/main)")
    p_plan.add_argument("--event", default=os.environ.get("GITHUB_EVENT_NAME", ""), help="GitHub event name")
    p_plan.add_argument("--sha", default=os.environ.get("GITHUB_SHA", ""), help="Current commit SHA")
    p_plan.add_argument("--cpp-hash", default="", help="Current C++ build input hash (exclude exact-hit presets)")
    p_plan.add_argument("--run-number", type=int, default=_env_int("GITHUB_RUN_NUMBER", 0), help="Actions run number")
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
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    return int(args.func(args))


if __name__ == "__main__":
    sys.exit(main())
