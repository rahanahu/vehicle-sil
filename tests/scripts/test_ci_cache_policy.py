#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Tests of scripts/ci_cache_policy.py: Actions cache budget planning, local pruning,
raw/zstd size measurement, upload gating, and real ccache lifecycle behavior.

    python3 -S tests/scripts/test_ci_cache_policy.py
"""

from __future__ import annotations

import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts" / "ci_cache_policy.py"

_SPEC = importlib.util.spec_from_file_location("ci_cache_policy", SCRIPT)
assert _SPEC is not None and _SPEC.loader is not None
policy = importlib.util.module_from_spec(_SPEC)
sys.modules[_SPEC.name] = policy
_SPEC.loader.exec_module(policy)


def _find_c_compiler() -> str | None:
    for candidate in ("cc", "gcc", "clang"):
        found = shutil.which(candidate)
        if found:
            return found
    return None


CCACHE_BIN = shutil.which("ccache")
C_COMPILER = _find_c_compiler()
ZSTD_BIN = shutil.which("zstd")
TAR_BIN = shutil.which("tar")

MAIN_SHA = "a" * 40
OLD_SHA = "b" * 40
NOW_EPOCH = 1_760_000_000.0  # Fixed UTC timestamp for deterministic age tests


def _iso_days_ago(days: float) -> str:
    ts = NOW_EPOCH - days * 86400.0
    from datetime import datetime, timezone

    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.0000000Z")


def _make_non_ccache_main_entries(start_id: int = 1000, size_each: int = 100_000_000) -> list[dict[str, object]]:
    entries: list[dict[str, object]] = []
    for idx, (_name, prefixes, _est) in enumerate(policy.NON_CCACHE_RESERVES):
        entries.append(
            {
                "id": start_id + idx,
                "key": f"{prefixes[0]}v1-fixture",
                "ref": "refs/heads/main",
                "size_in_bytes": size_each,
                "created_at": _iso_days_ago(1.0),
                "last_accessed_at": _iso_days_ago(0.1),
            }
        )
    return entries


def _make_ccache_main_entries(
    sizes: dict[str, int],
    ages_days: dict[str, float],
    *,
    cpp_hashes: dict[str, str] | None = None,
    start_id: int = 1,
) -> list[dict[str, object]]:
    hashes = cpp_hashes or {}
    entries: list[dict[str, object]] = []
    for idx, preset in enumerate(policy.PRESET_ORDER):
        if preset not in sizes:
            continue
        suffix = hashes.get(preset, "oldhash000000000")
        entries.append(
            {
                "id": start_id + idx,
                "key": f"ccache-{preset}-comp1234-{suffix}",
                "ref": "refs/heads/main",
                "size_in_bytes": sizes[preset],
                "created_at": _iso_days_ago(ages_days.get(preset, 2.0)),
                "last_accessed_at": _iso_days_ago(0.05),
            }
        )
    return entries


def _write_fake_ccache(directory: Path, body: str) -> Path:
    """Write a cross-platform fake ccache wrapper executable (POSIX sh / Windows .cmd via python)."""
    script_py = directory / "fake_ccache_impl.py"
    script_py.write_text(body, encoding="utf-8", newline="\n")
    if os.name == "nt":
        wrapper = directory / "fake_ccache.cmd"
        wrapper.write_text(f'@echo off\r\n"{sys.executable}" -S "{script_py}" %*\r\n', encoding="utf-8")
        return wrapper
    wrapper = directory / "fake_ccache.sh"
    wrapper.write_text(f'#!/bin/sh\nexec "{sys.executable}" -S "{script_py}" "$@"\n', encoding="utf-8", newline="\n")
    wrapper.chmod(wrapper.stat().st_mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)
    return wrapper


class ThresholdAndParsingTests(unittest.TestCase):
    def test_compute_threshold_bounds_and_rates(self) -> None:
        self.assertEqual(policy.compute_threshold(0), 0)
        # 5% of 343 = 17.15 -> ceil 18 -> clamped up to min_misses 20
        self.assertEqual(policy.compute_threshold(343), 20)
        # 5% of 725 = 36.25 -> ceil 37
        self.assertEqual(policy.compute_threshold(725), 37)
        # 5% of 2792 = 139.6 -> clamped down to max_misses_threshold 60
        self.assertEqual(policy.compute_threshold(2792), 60)
        # Exact percentage boundary (no floating-point ceil drift: 5% of 600 == 30)
        self.assertEqual(policy.compute_threshold(600), 30)

    def test_compute_evict_age(self) -> None:
        self.assertEqual(policy.compute_evict_age(build_start_epoch=1000, now_epoch=1100), "600s")
        self.assertEqual(policy.compute_evict_age(build_start_epoch=1000, now_epoch=1800), "920s")
        self.assertEqual(policy.compute_evict_age(build_start_epoch=0, now_epoch=1800), "7d")
        self.assertEqual(policy.compute_evict_age(build_start_epoch=2000, now_epoch=1800), "7d")
        self.assertEqual(
            policy.compute_evict_age(build_start_epoch=1000, now_epoch=1800, ctest_filter="^launch\\."),
            "none",
        )

    def test_parse_print_stats(self) -> None:
        sample = (
            "direct_cache_hit\t680\n"
            "preprocessed_cache_hit\t8\n"
            "cache_miss\t37\n"
            "cache_size_kibibyte\t512000\n"
            "max_cache_size_kibibyte\t819200\n"
        )
        stats = policy.parse_print_stats(sample)
        assert stats is not None
        self.assertEqual(stats.direct_hits, 680)
        self.assertEqual(stats.preprocessed_hits, 8)
        self.assertEqual(stats.hits, 688)
        self.assertEqual(stats.misses, 37)
        self.assertEqual(stats.cacheable, 725)
        self.assertEqual(stats.cache_size_kib, 512000)
        self.assertEqual(stats.max_cache_size_kib, 819200)
        self.assertIsNone(policy.parse_print_stats("direct_cache_hit\t10\n"))
        self.assertIsNone(policy.parse_print_stats("garbage output\n"))

    def test_parse_human_stats_v4_v3_and_zero(self) -> None:
        v4_text = (
            "Cacheable calls:    725 / 725 (100.0%)\n"
            "  Hits:             688 / 725 (94.90%)\n"
            "    Direct:         680 / 688 (98.84%)\n"
            "    Preprocessed:     8 / 688 ( 1.16%)\n"
            "  Misses:            37 / 725 ( 5.10%)\n"
            "Local storage:\n"
            "  Cache size (GiB): 0.5 / 0.8 (62.50%)\n"
            "  Hits:             999 / 999 (100.0%)\n"
            "  Misses:             0 / 999 ( 0.00%)\n"
        )
        s4 = policy.parse_human_stats(v4_text)
        assert s4 is not None
        self.assertEqual((s4.direct_hits, s4.preprocessed_hits, s4.misses), (680, 8, 37))
        self.assertEqual(s4.hits, 688)
        self.assertEqual(s4.cacheable, 725)

        v4_zero = "Local storage:\n  Cache size (GiB): 0.0 / 5.0 ( 0.00%)\n"
        s0 = policy.parse_human_stats(v4_zero)
        assert s0 is not None
        self.assertEqual((s0.hits, s0.misses, s0.cacheable), (0, 0, 0))

        v3_text = (
            "cache hit (direct)                   320\n"
            "cache hit (preprocessed)               3\n"
            "cache miss                            20\n"
            "cache size                         400.0 MB\n"
            "max cache size                     800.0 MB\n"
        )
        s3 = policy.parse_human_stats(v3_text)
        assert s3 is not None
        self.assertEqual((s3.direct_hits, s3.preprocessed_hits, s3.misses), (320, 3, 20))
        self.assertIsNone(policy.parse_human_stats("not ccache output"))


class PlanBudgetTests(unittest.TestCase):
    def _steady_state_8184mb(
        self,
        *,
        cpp_hashes: dict[str, str] | None = None,
        ages_days: dict[str, float] | None = None,
    ) -> tuple[list[dict[str, object]], int]:
        """Construct realistic 8.184 GB steady-state cache inventory (all 10 non-ccache + all 9 ccache).

        Total = 8,184,000,000 B -> remaining after 250 MB safety margin = 1,566,000,000 B.
        `linux-gcc-control` is 1,869,000,000 B (exceeds 1.566 GB remaining budget).
        """
        # 10 non-ccache caches totaling 2,115,000,000 B
        non_ccache = _make_non_ccache_main_entries(size_each=211_500_000)
        ccache_sizes = {
            "windows-mingw-release": 600_000_000,
            "windows-mingw-control": 450_000_000,
            "linux-gcc-control": 1_869_000_000,
            "linux-clang-asan": 700_000_000,
            "linux-clang-tsan": 700_000_000,
            "linux-gcc-debug": 550_000_000,
            "linux-gcc-release": 500_000_000,
            "linux-gcc-static": 350_000_000,
            "linux-oldest-cmake": 350_000_000,
        }
        default_ages = {
            "windows-mingw-release": 6.0,
            "windows-mingw-control": 5.5,
            "linux-gcc-control": 5.0,
            "linux-gcc-debug": 4.5,
            "linux-gcc-release": 4.0,
            "linux-clang-asan": 3.5,
            "linux-clang-tsan": 3.0,
            "linux-gcc-static": 2.5,
            "linux-oldest-cmake": 2.0,
        }
        if ages_days:
            default_ages.update(ages_days)
        ccaches = _make_ccache_main_entries(ccache_sizes, default_ages, cpp_hashes=cpp_hashes)
        all_caches = non_ccache + ccaches
        total = sum(int(c["size_in_bytes"]) for c in all_caches)
        self.assertEqual(total, 8_184_000_000)
        return all_caches, total

    def test_over_budget_12580mb_returns_empty(self) -> None:
        caches, base_total = self._steady_state_8184mb()
        # Add stale caches to reach 12.58 GB total.
        caches.append(
            {
                "id": 9999,
                "key": "ccache-linux-gcc-control-old-stale",
                "ref": "refs/pull/999/merge",
                "size_in_bytes": 12_580_000_000 - base_total,
                "created_at": _iso_days_ago(4.0),
            }
        )
        plan = policy.compute_budget_plan(
            caches=caches,
            usage_bytes=12_580_000_000,
            usage_count=len(caches),
            now_epoch=NOW_EPOCH,
            cpp_hash="newhash123456789",
            run_number=10,
        )
        self.assertEqual(plan.allow_map, {})
        self.assertEqual(plan.reason, "over-budget")
        self.assertEqual(plan.current_used_bytes, 12_580_000_000)
        self.assertLess(plan.remaining_budget_bytes, 0)

    def test_steady_state_8184mb_exact_hit_exclusion_and_round_robin_prevent_linux_starvation(self) -> None:
        # Part A: Windows 2 presets are already exact-hit on current cpp_hash -> excluded from budget!
        new_hash = "deadbeef01234567"
        caches_a, total_a = self._steady_state_8184mb(
            cpp_hashes={
                "windows-mingw-release": new_hash,
                "windows-mingw-control": new_hash,
            }
        )
        plan_a = policy.compute_budget_plan(
            caches=caches_a,
            usage_bytes=total_a,
            usage_count=len(caches_a),
            now_epoch=NOW_EPOCH,
            cpp_hash=new_hash,
            run_number=0,
        )
        self.assertEqual(plan_a.reason, "ok")
        self.assertEqual(plan_a.dynamic_reserve_bytes, 0)
        self.assertEqual(plan_a.remaining_budget_bytes, 1_566_000_000)
        self.assertIn("windows-mingw-release", plan_a.skipped_exact_hit)
        self.assertIn("windows-mingw-control", plan_a.skipped_exact_hit)
        self.assertNotIn("windows-mingw-release", plan_a.allow_map)
        self.assertNotIn("windows-mingw-control", plan_a.allow_map)
        self.assertNotIn("linux-gcc-control", plan_a.allow_map)  # 1.869 GB -> est 2.0 GB > 1.566 GB
        self.assertIn("linux-gcc-debug", plan_a.allow_map)
        self.assertIn("linux-gcc-release", plan_a.allow_map)
        self.assertLessEqual(sum(plan_a.allow_map.values()), plan_a.remaining_budget_bytes)

        # Part B: Windows 2 presets are NOT exact-hit and repeatedly skip saves (below threshold),
        # so their created_at stays oldest across consecutive runs; run_number rotation still
        # guarantees Linux presets (debug, release, asan, tsan, static, oldest-cmake) enter allow_map.
        caches_b, total_b = self._steady_state_8184mb()
        seen_admitted: set[str] = set()
        for run_num in range(9):
            plan_b = policy.compute_budget_plan(
                caches=caches_b,
                usage_bytes=total_b,
                usage_count=len(caches_b),
                now_epoch=NOW_EPOCH,
                cpp_hash=new_hash,
                run_number=run_num,
            )
            self.assertEqual(plan_b.reason, "ok")
            self.assertLessEqual(sum(plan_b.allow_map.values()), 1_566_000_000)
            # linux-gcc-control (1.869 GB -> est 2.0 GB) never exceeds the 1.566 GB budget.
            self.assertNotIn("linux-gcc-control", plan_b.allow_map)
            seen_admitted.update(plan_b.allow_map.keys())

        for expected_linux in (
            "linux-gcc-debug",
            "linux-gcc-release",
            "linux-clang-asan",
            "linux-clang-tsan",
            "linux-gcc-static",
            "linux-oldest-cmake",
        ):
            self.assertIn(expected_linux, seen_admitted, f"{expected_linux} was starved across 9 runs")

    def test_large_linux_gcc_control_waits_for_budget_then_admitted_when_space_opens(self) -> None:
        # At 8.184 GB used (remaining 1.566 GB), linux-gcc-control (1.869 GB -> est 2.0 GB) is skipped,
        # while smaller Linux presets that fit ARE admitted.
        caches, total = self._steady_state_8184mb()
        plan_tight = policy.compute_budget_plan(
            caches=caches,
            usage_bytes=total,
            usage_count=len(caches),
            now_epoch=NOW_EPOCH,
            cpp_hash="freshhash0000001",
            run_number=2,  # puts linux-gcc-control at the front of Tier 2
        )
        self.assertNotIn("linux-gcc-control", plan_tight.allow_map)
        self.assertTrue(any(p.startswith("linux-") for p in plan_tight.allow_map))

        # Once usage drops (e.g. 7.60 GB -> remaining 2.15 GB >= 2.0 GB cap), linux-gcc-control IS admitted.
        smaller_non_ccache = _make_non_ccache_main_entries(size_each=153_100_000)
        ccaches = [c for c in caches if str(c["key"]).startswith("ccache-")]
        freed_caches = smaller_non_ccache + ccaches
        freed_total = sum(int(c["size_in_bytes"]) for c in freed_caches)
        self.assertEqual(freed_total, 7_600_000_000)
        plan_open = policy.compute_budget_plan(
            caches=freed_caches,
            usage_bytes=freed_total,
            usage_count=len(freed_caches),
            now_epoch=NOW_EPOCH,
            cpp_hash="freshhash0000001",
            run_number=2,
        )
        self.assertEqual(plan_open.remaining_budget_bytes, 2_150_000_000)
        self.assertIn("linux-gcc-control", plan_open.allow_map)
        self.assertEqual(plan_open.allow_map["linux-gcc-control"], 2_000_000_000)

    def test_unsaved_cold_recovery_beats_existing_caches(self) -> None:
        # linux-gcc-debug has 0 entries on main (evicted); windows-mingw-release has an existing entry.
        # With only 650 MB remaining, unsaved linux-gcc-debug MUST take priority over saved Windows.
        non_ccache = _make_non_ccache_main_entries(size_each=500_000_000)  # 5.0 GB
        ccache_sizes = {
            "windows-mingw-release": 600_000_000,
            "windows-mingw-control": 450_000_000,
            "linux-gcc-control": 1_200_000_000,
            "linux-clang-asan": 600_000_000,
            "linux-clang-tsan": 600_000_000,
            # linux-gcc-debug intentionally omitted (unsaved / cold)
            "linux-gcc-release": 350_000_000,
            "linux-gcc-static": 150_000_000,
            "linux-oldest-cmake": 150_000_000,
        }
        ccaches = _make_ccache_main_entries(ccache_sizes, {"windows-mingw-release": 6.5})
        all_caches = non_ccache + ccaches
        total = sum(int(c["size_in_bytes"]) for c in all_caches)
        self.assertEqual(total, 9_100_000_000)  # remaining = 10.0 - 9.1 - 0.25 = 0.65 GB

        plan = policy.compute_budget_plan(
            caches=all_caches,
            usage_bytes=total,
            usage_count=len(all_caches),
            now_epoch=NOW_EPOCH,
            cpp_hash="coldrecover00001",
            run_number=0,
        )
        self.assertEqual(plan.remaining_budget_bytes, 650_000_000)
        self.assertEqual(plan.allow_map, {"linux-gcc-debug": 600_000_000})

    def test_sequential_saves_exhaust_budget_and_recover_after_expiry(self) -> None:
        non_ccache = _make_non_ccache_main_entries(size_each=250_000_000)  # 2.5 GB
        ccache_sizes = {p: 600_000_000 for p in policy.PRESET_ORDER}
        ccaches = _make_ccache_main_entries(ccache_sizes, {p: 3.0 for p in policy.PRESET_ORDER})
        # Run 1: 7.9 GB used -> remaining 1.85 GB -> admits presets up to 1.85 GB
        caches_r1 = non_ccache + ccaches
        total_r1 = sum(int(c["size_in_bytes"]) for c in caches_r1)
        self.assertEqual(total_r1, 7_900_000_000)
        p1 = policy.compute_budget_plan(
            caches=caches_r1, usage_bytes=total_r1, usage_count=len(caches_r1), now_epoch=NOW_EPOCH, run_number=1
        )
        self.assertEqual(p1.reason, "ok")
        self.assertGreaterEqual(len(p1.allow_map), 2)
        self.assertLessEqual(sum(p1.allow_map.values()), 1_850_000_000)

        # Run 2: After Run 1 saved ~1.7 GB (total 9.6 GB, remaining 150 MB) -> no preset fits -> {}
        extra_r2 = [
            {
                "id": 5000,
                "key": "ccache-uploaded-r1",
                "ref": "refs/heads/main",
                "size_in_bytes": 1_700_000_000,
                "created_at": _iso_days_ago(0.01),
            }
        ]
        caches_r2 = caches_r1 + extra_r2
        total_r2 = sum(int(c["size_in_bytes"]) for c in caches_r2)
        self.assertEqual(total_r2, 9_600_000_000)
        p2 = policy.compute_budget_plan(
            caches=caches_r2, usage_bytes=total_r2, usage_count=len(caches_r2), now_epoch=NOW_EPOCH, run_number=2
        )
        self.assertEqual(p2.allow_map, {})
        self.assertEqual(p2.reason, "budget-too-small")

        # Run 3: After old entries expire (total drops to 7.4 GB, remaining 2.35 GB) -> recovers!
        caches_r3 = _make_non_ccache_main_entries(size_each=200_000_000) + ccaches
        total_r3 = sum(int(c["size_in_bytes"]) for c in caches_r3)
        self.assertEqual(total_r3, 7_400_000_000)
        p3 = policy.compute_budget_plan(
            caches=caches_r3, usage_bytes=total_r3, usage_count=len(caches_r3), now_epoch=NOW_EPOCH, run_number=3
        )
        self.assertEqual(p3.reason, "ok")
        self.assertGreaterEqual(len(p3.allow_map), 3)

    def test_all_9_lineages_simultaneously_unsaved_respects_hard_cap(self) -> None:
        # 7.5 GB used, all 9 ccache lineages unsaved (would sum to 5.6 GB if uncapped) -> capped <= 2.25 GB.
        non_ccache = _make_non_ccache_main_entries(size_each=750_000_000)
        plan = policy.compute_budget_plan(
            caches=non_ccache,
            usage_bytes=7_500_000_000,
            usage_count=len(non_ccache),
            now_epoch=NOW_EPOCH,
            run_number=0,
        )
        self.assertEqual(plan.reason, "ok")
        self.assertEqual(plan.remaining_budget_bytes, 2_250_000_000)
        self.assertLessEqual(sum(plan.allow_map.values()), 2_250_000_000)
        self.assertLessEqual(
            plan.current_used_bytes + sum(plan.allow_map.values()) + policy.DEFAULT_SAFETY_MARGIN_BYTES,
            policy.DEFAULT_BUDGET_BYTES,
        )
        # Tier 1 puts unsaved Windows presets first.
        self.assertIn("windows-mingw-release", plan.allow_map)
        self.assertIn("windows-mingw-control", plan.allow_map)

    def test_dynamic_non_ccache_reserve_absent_vs_present(self) -> None:
        # All 10 non-ccache present on refs/heads/main -> dynamic_reserve == 0 (no over-reservation).
        caches_present, total_present = self._steady_state_8184mb()
        plan_present = policy.compute_budget_plan(
            caches=caches_present,
            usage_bytes=total_present,
            usage_count=len(caches_present),
            now_epoch=NOW_EPOCH,
        )
        self.assertEqual(plan_present.dynamic_reserve_bytes, 0)
        self.assertEqual(plan_present.missing_non_ccache, ())
        self.assertGreater(len(plan_present.allow_map), 0)

        # Move msys64 and node-modules off refs/heads/main to a PR ref -> must reserve 1.45 GB + 0.25 GB!
        caches_missing = []
        for entry in caches_present:
            cloned = dict(entry)
            key = str(cloned["key"])
            if key.startswith(("msys64-", "node-modules-")):
                cloned["ref"] = "refs/pull/42/merge"
            caches_missing.append(cloned)
        plan_missing = policy.compute_budget_plan(
            caches=caches_missing,
            usage_bytes=total_present,
            usage_count=len(caches_missing),
            now_epoch=NOW_EPOCH,
        )
        self.assertEqual(plan_missing.dynamic_reserve_bytes, 1_450_000_000 + 250_000_000)
        self.assertEqual(set(plan_missing.missing_non_ccache), {"msys64", "node-modules"})
        self.assertEqual(plan_missing.allow_map, {})
        self.assertEqual(plan_missing.reason, "over-budget")

    def test_api_pagination_only_queries_cache_endpoints(self) -> None:
        # 125 caches across 2 pages (100 + 25) including PR refs; verify ONLY /actions/caches and
        # /actions/cache/usage are called (no /actions/workflows/ lookup that could 404).
        non_ccache = _make_non_ccache_main_entries(size_each=50_000_000)  # 10 entries = 500 MB
        pr_caches = [
            {
                "id": 2000 + i,
                "key": f"pr-temp-{i}",
                "ref": f"refs/pull/{i}/merge",
                "size_in_bytes": 10_000_000,
                "created_at": _iso_days_ago(1.0),
            }
            for i in range(115)
        ]
        all_125 = non_ccache + pr_caches
        total_bytes = sum(int(c["size_in_bytes"]) for c in all_125)
        requested_urls: list[str] = []

        def fake_http(url: str, _token: str, _timeout: float) -> tuple[int, object]:
            requested_urls.append(url)
            if "/actions/workflows/" in url:
                return 404, {"message": "Not Found"}
            if "/actions/caches?per_page=100&page=1" in url:
                return 200, {"total_count": 125, "actions_caches": all_125[:100]}
            if "/actions/caches?per_page=100&page=2" in url:
                return 200, {"total_count": 125, "actions_caches": all_125[100:]}
            if "/actions/cache/usage" in url:
                return 200, {"active_caches_size_in_bytes": total_bytes, "active_caches_count": 125}
            return 500, {}

        plan = policy.plan_budget(
            repo="rahanahu/vehicle-sil",
            ref="refs/heads/main",
            event="push",
            sha=MAIN_SHA,
            token="ghs_dummy",
            remote_main_sha=MAIN_SHA,
            now_epoch=NOW_EPOCH,
            http_get=fake_http,
        )
        self.assertEqual(plan.reason, "ok")
        self.assertEqual(plan.current_used_bytes, total_bytes)
        self.assertTrue(any("page=2" in u for u in requested_urls))
        self.assertFalse(any("/actions/workflows/" in u for u in requested_urls))
        self.assertGreater(len(plan.allow_map), 0)

    def test_api_truncation_errors_usage_mismatch_and_small_drift(self) -> None:
        # 1. Truncated pages (total_count=125, page 2 returns empty) -> fail-closed
        def fake_truncated(url: str, _token: str, _timeout: float) -> tuple[int, object]:
            if "page=1" in url:
                return 200, {"total_count": 125, "actions_caches": _make_non_ccache_main_entries()[:10]}
            return 200, {"total_count": 125, "actions_caches": []}

        with contextlib.redirect_stderr(io.StringIO()):
            p_trunc = policy.plan_budget(
                repo="o/r",
                ref="refs/heads/main",
                event="push",
                sha=MAIN_SHA,
                token="t",
                remote_main_sha=MAIN_SHA,
                http_get=fake_truncated,
            )
        self.assertEqual(p_trunc.allow_map, {})
        self.assertEqual(p_trunc.reason, "api-incomplete-pages")

        # 2. HTTP 500 error -> fail-closed
        def fake_500(_url: str, _token: str, _timeout: float) -> tuple[int, object]:
            return 500, {"message": "server error"}

        with contextlib.redirect_stderr(io.StringIO()):
            p_500 = policy.plan_budget(
                repo="o/r",
                ref="refs/heads/main",
                event="push",
                sha=MAIN_SHA,
                token="t",
                remote_main_sha=MAIN_SHA,
                http_get=fake_500,
            )
        self.assertEqual(p_500.allow_map, {})
        self.assertEqual(p_500.reason, "api-error")

        # 3. Malformed payload (negative size) -> fail-closed
        def fake_malformed(_url: str, _token: str, _timeout: float) -> tuple[int, object]:
            return 200, {
                "total_count": 1,
                "actions_caches": [
                    {"id": 1, "key": "k", "ref": "refs/heads/main", "size_in_bytes": -5, "created_at": _iso_days_ago(1)}
                ],
            }

        with contextlib.redirect_stderr(io.StringIO()):
            p_bad = policy.plan_budget(
                repo="o/r",
                ref="refs/heads/main",
                event="push",
                sha=MAIN_SHA,
                token="t",
                remote_main_sha=MAIN_SHA,
                http_get=fake_malformed,
            )
        self.assertEqual(p_bad.allow_map, {})
        self.assertEqual(p_bad.reason, "api-invalid-payload")

        # 4. Wild usage mismatch (listed 2 GB vs usage 8 GB) -> fail-closed
        caches_small = _make_non_ccache_main_entries(size_each=200_000_000)  # 2.0 GB
        with contextlib.redirect_stderr(io.StringIO()):
            p_mismatch = policy.compute_budget_plan(
                caches=caches_small,
                usage_bytes=8_000_000_000,
                usage_count=len(caches_small),
                now_epoch=NOW_EPOCH,
            )
        self.assertEqual(p_mismatch.allow_map, {})
        self.assertEqual(p_mismatch.reason, "api-usage-mismatch")

        # 5. Small eventual-consistency drift (listed 7.9 GB vs usage 8.1 GB) -> accepted conservatively using max
        caches_8, total_8 = self._steady_state_8184mb()
        p_drift = policy.compute_budget_plan(
            caches=caches_8,
            usage_bytes=total_8 + 200_000_000,
            usage_count=len(caches_8),
            now_epoch=NOW_EPOCH,
        )
        self.assertEqual(p_drift.reason, "ok")
        self.assertEqual(p_drift.current_used_bytes, total_8 + 200_000_000)

    def test_stale_sha_and_non_main_or_pr_suppression(self) -> None:
        called = False

        def must_not_call(_url: str, _token: str, _timeout: float) -> tuple[int, object]:
            nonlocal called
            called = True
            return 200, {}

        # Pull request
        p_pr = policy.plan_budget(
            repo="o/r",
            ref="refs/pull/42/merge",
            event="pull_request",
            sha=MAIN_SHA,
            token="t",
            remote_main_sha=MAIN_SHA,
            http_get=must_not_call,
        )
        self.assertEqual(p_pr.allow_map, {})
        self.assertEqual(p_pr.reason, "non-main-or-pr")
        self.assertFalse(called)

        # Stale SHA rerun on main
        p_stale = policy.plan_budget(
            repo="o/r",
            ref="refs/heads/main",
            event="push",
            sha=OLD_SHA,
            token="t",
            remote_main_sha=MAIN_SHA,
            http_get=must_not_call,
        )
        self.assertEqual(p_stale.allow_map, {})
        self.assertEqual(p_stale.reason, "stale-sha")
        self.assertFalse(called)

        # Remote check failure -> fail-closed
        p_remote_err = policy.plan_budget(
            repo="o/r",
            ref="refs/heads/main",
            event="push",
            sha=MAIN_SHA,
            token="t",
            resolve_remote_sha_fn=lambda _r, _t: None,
            http_get=must_not_call,
        )
        self.assertEqual(p_remote_err.allow_map, {})
        self.assertEqual(p_remote_err.reason, "stale-check-failed")
        self.assertFalse(called)


class PruneAndDecideMockTests(unittest.TestCase):
    def _make_fake_ccache_stats(
        self,
        tmp: Path,
        *,
        direct: int,
        preprocessed: int,
        misses: int,
        fail_print_stats: bool = False,
        fail_human_stats: bool = False,
        fail_evict: bool = False,
        delete_stale_on_evict: bool = False,
    ) -> tuple[Path, Path]:
        log_file = tmp / "ccache_calls.log"
        body = f"""
import json, os, sys
from pathlib import Path

log_file = Path({str(log_file)!r})
args = sys.argv[1:]
with log_file.open("a", encoding="utf-8") as fh:
    fh.write(json.dumps(args) + "\\n")

if args == ["--print-stats"]:
    if {fail_print_stats!r}:
        sys.exit(1)
    print("direct_cache_hit\\t{direct}")
    print("preprocessed_cache_hit\\t{preprocessed}")
    print("cache_miss\\t{misses}")
    print("cache_size_kibibyte\\t1024")
    print("max_cache_size_kibibyte\\t819200")
    sys.exit(0)

if args == ["-s"]:
    if {fail_human_stats!r}:
        sys.exit(1)
    total = {direct + preprocessed + misses}
    hits = {direct + preprocessed}
    if total == 0:
        print("Local storage:")
        print("  Cache size (GiB): 0.0 / 0.8 ( 0.00%)")
    else:
        print(f"Cacheable calls: {{total}} / {{total}} (100.0%)")
        print(f"  Hits: {{hits}} / {{total}}")
        print(f"    Direct: {direct}")
        print(f"    Preprocessed: {preprocessed}")
        print(f"  Misses: {misses} / {{total}}")
        print("Local storage:")
        print("  Cache size (GiB): 0.1 / 0.8 (12.50%)")
    sys.exit(0)

if len(args) >= 2 and args[0] == "--evict-older-than":
    if {fail_evict!r}:
        print("ccache: error: unknown option: --evict-older-than", file=sys.stderr)
        sys.exit(1)
    if {delete_stale_on_evict!r}:
        stale = Path(os.environ["CCACHE_DIR"]) / "stale.blob"
        if stale.exists():
            stale.unlink()
    sys.exit(0)

if args == ["-c"]:
    sys.exit(0)

sys.exit(0)
"""
        return _write_fake_ccache(tmp, body), log_file

    def _populate_dir(self, ccache_dir: Path, keep_bytes: int = 4096, stale_bytes: int = 8192) -> None:
        ccache_dir.mkdir(parents=True, exist_ok=True)
        (ccache_dir / "keep.blob").write_bytes(os.urandom(keep_bytes))
        if stale_bytes > 0:
            (ccache_dir / "stale.blob").write_bytes(os.urandom(stale_bytes))

    def test_decision_matrix_cases(self) -> None:
        cases = [
            # (desc, ref, allow_json, matched_key, exact_hit, direct, pre, misses, age_days, expected_save, expected_reason)
            ("exact hit", "refs/heads/main", '{"linux-gcc-debug": 500000000}', "ccache-x", True, 700, 0, 0, 1.0, False, "exact-hit"),
            ("cold restore below min_misses still saves", "refs/heads/main", '{"linux-gcc-debug": 500000000}', "", False, 0, 0, 5, None, True, "cold-restore"),
            ("small change 2/725 skips save", "refs/heads/main", '{"linux-gcc-debug": 500000000}', "ccache-old", False, 723, 0, 2, 1.0, False, "below-threshold"),
            ("small change 8/725 skips save", "refs/heads/main", '{"linux-gcc-debug": 500000000}', "ccache-old", False, 717, 0, 8, 1.0, False, "below-threshold"),
            ("threshold hit 37/725 saves", "refs/heads/main", '{"linux-gcc-debug": 500000000}', "ccache-old", False, 688, 0, 37, 1.0, True, "miss-threshold"),
            ("threshold hit 20/343 saves", "refs/heads/main", '{"linux-gcc-debug": 500000000}', "ccache-old", False, 323, 0, 20, 1.0, True, "miss-threshold"),
            ("threshold cap 60/2792 saves", "refs/heads/main", '{"linux-gcc-debug": 500000000}', "ccache-old", False, 2732, 0, 60, 1.0, True, "miss-threshold"),
            ("stale age refresh >= 5d saves", "refs/heads/main", '{"linux-gcc-debug": 500000000}', "ccache-old", False, 720, 0, 5, 5.5, True, "stale-refresh"),
            ("zero compilations with matched key skips", "refs/heads/main", '{"linux-gcc-debug": 500000000}', "ccache-old", False, 0, 0, 0, 1.0, False, "no-compilations"),
            ("zero compilations on cold restore skips", "refs/heads/main", '{"linux-gcc-debug": 500000000}', "", False, 0, 0, 0, None, False, "no-compilations"),
            ("budget not allowed skips", "refs/heads/main", "{}", "", False, 0, 0, 100, None, False, "budget-not-allowed"),
            ("PR ref skips upload", "refs/pull/77/merge", '{"linux-gcc-debug": 500000000}', "", False, 0, 0, 100, None, False, "non-main-ref"),
        ]
        for desc, ref, allow_json, matched_key, exact_hit, direct, pre, misses, age_days, exp_save, exp_reason in cases:
            with self.subTest(desc=desc), tempfile.TemporaryDirectory() as td:
                tmp = Path(td)
                ccache_dir = tmp / ".ccache"
                self._populate_dir(ccache_dir, keep_bytes=4096, stale_bytes=8192)
                fake_bin, _ = self._make_fake_ccache_stats(
                    tmp,
                    direct=direct,
                    preprocessed=pre,
                    misses=misses,
                    delete_stale_on_evict=True,
                )
                dec = policy.prune_and_decide(
                    preset="linux-gcc-debug",
                    ccache_dir=ccache_dir,
                    ref=ref,
                    allow_json=allow_json,
                    cache_age_days=age_days,
                    matched_key=matched_key,
                    exact_hit=exact_hit,
                    build_start_epoch=1000,
                    now_epoch=1200,
                    ccache_bin=str(fake_bin),
                )
                self.assertEqual(dec.should_save, exp_save, desc)
                self.assertEqual(dec.reason, exp_reason, desc)
                # Even when should_save=False (PR / over-budget / below-threshold), unfiltered builds
                # prune locally and record pre_prune_bytes & post_prune_bytes!
                self.assertEqual(dec.pre_prune_bytes, 4096 + 8192, desc)
                self.assertEqual(dec.post_prune_bytes, 4096, desc)
                if TAR_BIN and ZSTD_BIN:
                    self.assertGreater(dec.post_prune_zstd_bytes, 0, desc)

    def test_human_stats_fallback_and_stats_unavailable_safe_side(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            ccache_dir = tmp / ".ccache"
            self._populate_dir(ccache_dir)
            # --print-stats fails -> falls back to `ccache -s`
            fake_fallback, _ = self._make_fake_ccache_stats(
                tmp, direct=688, preprocessed=0, misses=37, fail_print_stats=True
            )
            dec = policy.prune_and_decide(
                preset="linux-gcc-debug",
                ccache_dir=ccache_dir,
                ref="refs/heads/main",
                allow_json='{"linux-gcc-debug": 500000000}',
                matched_key="ccache-old",
                build_start_epoch=1000,
                now_epoch=1200,
                ccache_bin=str(fake_fallback),
            )
            self.assertTrue(dec.should_save)
            self.assertEqual(dec.reason, "miss-threshold")
            self.assertEqual((dec.hits, dec.misses), (688, 37))

        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            ccache_dir = tmp / ".ccache"
            self._populate_dir(ccache_dir)
            # Both --print-stats and -s fail -> safe side should_save=False even with matched_key=""
            fake_broken, _ = self._make_fake_ccache_stats(
                tmp, direct=0, preprocessed=0, misses=0, fail_print_stats=True, fail_human_stats=True
            )
            stderr_buf = io.StringIO()
            with contextlib.redirect_stderr(stderr_buf):
                dec2 = policy.prune_and_decide(
                    preset="linux-gcc-debug",
                    ccache_dir=ccache_dir,
                    ref="refs/heads/main",
                    allow_json='{"linux-gcc-debug": 500000000}',
                    matched_key="",
                    build_start_epoch=1000,
                    now_epoch=1200,
                    ccache_bin=str(fake_broken),
                )
            self.assertFalse(dec2.should_save)
            self.assertEqual(dec2.reason, "stats-unavailable")
            self.assertIn("warning", stderr_buf.getvalue().lower())

    def test_size_cap_exceeded_suppresses_save_with_and_without_zstd(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            ccache_dir = tmp / ".ccache"
            self._populate_dir(ccache_dir, keep_bytes=32_768, stale_bytes=0)
            fake_bin, _ = self._make_fake_ccache_stats(tmp, direct=0, preprocessed=0, misses=50)

            # Without zstd (simulated missing zstd_bin="") -> falls back to post_prune_bytes > max_save_bytes
            stderr_buf = io.StringIO()
            with contextlib.redirect_stderr(stderr_buf):
                dec_raw = policy.prune_and_decide(
                    preset="windows-mingw-release",
                    ccache_dir=ccache_dir,
                    ref="refs/heads/main",
                    allow_json='{"windows-mingw-release": 10000}',
                    matched_key="",
                    build_start_epoch=1000,
                    now_epoch=1200,
                    ccache_bin=str(fake_bin),
                    zstd_bin="",
                )
            self.assertFalse(dec_raw.should_save)
            self.assertEqual(dec_raw.reason, "size-cap-exceeded")
            self.assertEqual(dec_raw.post_prune_zstd_bytes, -1)
            self.assertEqual(dec_raw.post_prune_bytes, 32_768)
            self.assertIn("exceeds", stderr_buf.getvalue())

            # With zstd (if available): random 32 KiB won't compress below 1000 bytes -> still rejected.
            if TAR_BIN and ZSTD_BIN:
                stderr_buf2 = io.StringIO()
                with contextlib.redirect_stderr(stderr_buf2):
                    dec_zstd = policy.prune_and_decide(
                        preset="windows-mingw-release",
                        ccache_dir=ccache_dir,
                        ref="refs/heads/main",
                        allow_json='{"windows-mingw-release": 1000}',
                        matched_key="",
                        build_start_epoch=1000,
                        now_epoch=1200,
                        ccache_bin=str(fake_bin),
                    )
                self.assertFalse(dec_zstd.should_save)
                self.assertEqual(dec_zstd.reason, "size-cap-exceeded")
                self.assertGreater(dec_zstd.post_prune_zstd_bytes, 1000)

    def test_unsupported_evict_older_than_falls_back_without_failing(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            ccache_dir = tmp / ".ccache"
            self._populate_dir(ccache_dir, keep_bytes=4096, stale_bytes=0)
            fake_bin, log_file = self._make_fake_ccache_stats(
                tmp, direct=688, preprocessed=0, misses=37, fail_evict=True
            )
            stderr_buf = io.StringIO()
            with contextlib.redirect_stderr(stderr_buf):
                dec = policy.prune_and_decide(
                    preset="linux-gcc-debug",
                    ccache_dir=ccache_dir,
                    ref="refs/heads/main",
                    allow_json='{"linux-gcc-debug": 500000000}',
                    matched_key="ccache-old",
                    build_start_epoch=1000,
                    now_epoch=1200,
                    ccache_bin=str(fake_bin),
                )
            self.assertEqual(dec.evict_age, "unsupported")
            self.assertTrue(dec.should_save)
            self.assertEqual(dec.reason, "miss-threshold")
            self.assertIn("--evict-older-than", stderr_buf.getvalue())
            calls = [json.loads(line) for line in log_file.read_text(encoding="utf-8").splitlines()]
            self.assertIn(["-c"], calls)

    def test_cli_stdlib_isolated_outputs_and_step_summary_on_skip(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            ccache_dir = tmp / ".ccache"
            self._populate_dir(ccache_dir, keep_bytes=4096, stale_bytes=4096)
            fake_bin, _ = self._make_fake_ccache_stats(
                tmp, direct=720, preprocessed=0, misses=5, delete_stale_on_evict=True
            )
            gh_out = tmp / "github_output.txt"
            gh_sum = tmp / "step_summary.md"
            proc = subprocess.run(
                [
                    sys.executable,
                    "-S",
                    str(SCRIPT),
                    "prune-and-decide",
                    "--preset",
                    "linux-gcc-debug",
                    "--ccache-dir",
                    str(ccache_dir),
                    "--ref",
                    "refs/pull/123/merge",
                    "--allow-json",
                    "{}",
                    "--matched-key",
                    "ccache-linux-gcc-debug-old",
                    "--exact-hit",
                    "false",
                    "--build-start-epoch",
                    "1000",
                    "--ccache-bin",
                    str(fake_bin),
                    "--github-output",
                    str(gh_out),
                    "--step-summary",
                    str(gh_sum),
                ],
                capture_output=True,
                text=True,
                encoding="utf-8",
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertIn("should_save=false", proc.stdout)
            self.assertIn("pre_prune_bytes=8192", proc.stdout)
            self.assertIn("post_prune_bytes=4096", proc.stdout)
            outputs = dict(
                line.split("=", 1) for line in gh_out.read_text(encoding="utf-8").splitlines() if "=" in line
            )
            self.assertEqual(outputs["should_save"], "false")
            self.assertEqual(outputs["reason"], "non-main-ref")
            self.assertEqual(outputs["pre_prune_bytes"], "8192")
            self.assertEqual(outputs["post_prune_bytes"], "4096")
            summary_md = gh_sum.read_text(encoding="utf-8")
            self.assertIn("linux-gcc-debug", summary_md)
            self.assertIn("non-main-ref", summary_md)


@unittest.skipIf(CCACHE_BIN is None or C_COMPILER is None, "real ccache and a C compiler are required")
class RealCcacheLifecycleTests(unittest.TestCase):
    def _compile(self, src: Path, obj: Path, env: dict[str, str]) -> None:
        assert CCACHE_BIN is not None and C_COMPILER is not None
        proc = subprocess.run(
            [CCACHE_BIN, C_COMPILER, "-c", str(src), "-o", str(obj)],
            env=env,
            capture_output=True,
            text=True,
        )
        self.assertEqual(proc.returncode, 0, f"compile failed:\n{proc.stdout}\n{proc.stderr}")

    def _backdate_ccache(self, ccache_dir: Path, seconds_ago: int = 3600) -> float:
        old_ts = time.time() - seconds_ago
        for path in ccache_dir.rglob("*"):
            if path.is_file():
                os.utime(path, (old_ts, old_ts))
        return old_ts

    def _zero_stats(self, env: dict[str, str]) -> None:
        assert CCACHE_BIN is not None
        subprocess.run([CCACHE_BIN, "-z"], env=env, check=True, capture_output=True)

    def test_direct_hit_refreshes_result_and_manifest_and_survives_prune(self) -> None:
        assert CCACHE_BIN is not None
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            ccache_dir = tmp / ".ccache"
            env = {**os.environ, "CCACHE_DIR": str(ccache_dir)}
            keep_c = tmp / "keep.c"
            stale_c = tmp / "stale.c"
            keep_c.write_text("int keep_val(void) { return 41; }\n", encoding="utf-8")
            stale_c.write_text("int stale_val(void) { return 42; }\n", encoding="utf-8")

            self._compile(keep_c, tmp / "keep.o", env)
            self._compile(stale_c, tmp / "stale.o", env)

            old_ts = self._backdate_ccache(ccache_dir, seconds_ago=3600)
            self._zero_stats(env)
            build_start = int(time.time())
            self._compile(keep_c, tmp / "keep.o", env)

            stats_before = policy.read_ccache_stats(CCACHE_BIN, env=env)
            assert stats_before is not None
            self.assertEqual(stats_before.direct_hits, 1)
            self.assertEqual(stats_before.misses, 0)

            # Confirm BOTH manifest and result files for keep.c had mtimes refreshed on direct hit.
            refreshed = [
                p
                for p in ccache_dir.rglob("*")
                if p.is_file() and p.name.endswith(("M", "R")) and p.stat().st_mtime > old_ts + 60
            ]
            refreshed_kinds = {p.name[-1] for p in refreshed}
            self.assertEqual(refreshed_kinds, {"M", "R"}, f"expected M and R refreshed, got {refreshed}")

            dec = policy.prune_and_decide(
                preset="linux-gcc-debug",
                ccache_dir=ccache_dir,
                ref="refs/heads/main",
                allow_json='{"linux-gcc-debug": 500000000}',
                matched_key="ccache-old",
                build_start_epoch=build_start,
                ccache_bin=CCACHE_BIN,
                env=env,
            )
            self.assertFalse(dec.should_save)
            self.assertEqual(dec.reason, "below-threshold")
            self.assertGreater(dec.pre_prune_bytes, dec.post_prune_bytes)

            # keep.c must still be a direct hit; stale.c must have been evicted (miss).
            self._zero_stats(env)
            self._compile(keep_c, tmp / "keep.o", env)
            s_keep = policy.read_ccache_stats(CCACHE_BIN, env=env)
            assert s_keep is not None
            self.assertEqual((s_keep.direct_hits, s_keep.misses), (1, 0))

            self._zero_stats(env)
            self._compile(stale_c, tmp / "stale.o", env)
            s_stale = policy.read_ccache_stats(CCACHE_BIN, env=env)
            assert s_stale is not None
            self.assertEqual((s_stale.hits, s_stale.misses), (0, 1))

    def test_preprocessed_hit_refreshes_entry_and_survives_prune(self) -> None:
        assert CCACHE_BIN is not None
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            ccache_dir = tmp / ".ccache"
            env = {**os.environ, "CCACHE_DIR": str(ccache_dir)}
            hdr = tmp / "p.h"
            src = tmp / "p.c"
            old_c = tmp / "old.c"
            hdr.write_text("#define P_VAL 7\n", encoding="utf-8")
            src.write_text('#include "p.h"\nint p_fn(void) { return P_VAL; }\n', encoding="utf-8")
            old_c.write_text("int old_fn(void) { return 9; }\n", encoding="utf-8")

            self._compile(src, tmp / "p.o", env)
            self._compile(old_c, tmp / "old.o", env)
            self._backdate_ccache(ccache_dir, seconds_ago=3600)

            # Comment-only edit in included header triggers direct miss -> preprocessed cache hit.
            hdr.write_text("/* comment-only edit */\n#define P_VAL 7\n", encoding="utf-8")
            self._zero_stats(env)
            build_start = int(time.time())
            self._compile(src, tmp / "p.o", env)

            stats = policy.read_ccache_stats(CCACHE_BIN, env=env)
            assert stats is not None
            self.assertEqual(stats.direct_hits, 0)
            self.assertEqual(stats.preprocessed_hits, 1)
            self.assertEqual(stats.misses, 0)

            policy.prune_and_decide(
                preset="linux-gcc-debug",
                ccache_dir=ccache_dir,
                ref="refs/heads/main",
                allow_json="{}",
                matched_key="ccache-old",
                build_start_epoch=build_start,
                ccache_bin=CCACHE_BIN,
                env=env,
            )

            # p.c must still hit (now direct hit because manifest was updated too); old.c must miss.
            self._zero_stats(env)
            self._compile(src, tmp / "p.o", env)
            s_p = policy.read_ccache_stats(CCACHE_BIN, env=env)
            assert s_p is not None
            self.assertEqual((s_p.hits, s_p.misses), (1, 0))

            self._zero_stats(env)
            self._compile(old_c, tmp / "old.o", env)
            s_old = policy.read_ccache_stats(CCACHE_BIN, env=env)
            assert s_old is not None
            self.assertEqual((s_old.hits, s_old.misses), (0, 1))

    def test_full_build_prune_restore_small_change_and_revert_lifecycle(self) -> None:
        assert CCACHE_BIN is not None
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            ccache_b1 = tmp / "ccache_run1"
            env_b1 = {**os.environ, "CCACHE_DIR": str(ccache_b1)}
            keep1 = tmp / "keep1.c"
            keep2 = tmp / "keep2.c"
            obsolete = tmp / "obsolete.c"
            keep1.write_text("int keep1(void) { return 1; }\n", encoding="utf-8")
            keep2.write_text("int keep2(void) { return 2; }\n", encoding="utf-8")
            obsolete.write_text("int obsolete(void) { return 99; }\n", encoding="utf-8")

            # Build 1: populate all 3 TUs, then age all cache files.
            self._compile(keep1, tmp / "keep1.o", env_b1)
            self._compile(keep2, tmp / "keep2.o", env_b1)
            self._compile(obsolete, tmp / "obsolete.o", env_b1)
            self._backdate_ccache(ccache_b1, seconds_ago=3600)

            # Build 2: keep1 hits, keep2 is modified (miss), obsolete is no longer built.
            keep2.write_text("int keep2(void) { return 20; }\n", encoding="utf-8")
            self._zero_stats(env_b1)
            b2_start = int(time.time())
            self._compile(keep1, tmp / "keep1.o", env_b1)
            self._compile(keep2, tmp / "keep2.o", env_b1)

            dec_b2 = policy.prune_and_decide(
                preset="linux-gcc-debug",
                ccache_dir=ccache_b1,
                ref="refs/heads/main",
                allow_json='{"linux-gcc-debug": 500000000}',
                matched_key="ccache-linux-gcc-debug-old",
                build_start_epoch=b2_start,
                min_misses=1,
                ccache_bin=CCACHE_BIN,
                env=env_b1,
            )
            self.assertTrue(dec_b2.should_save)
            self.assertEqual(dec_b2.reason, "miss-threshold")
            self.assertGreater(dec_b2.pre_prune_bytes, dec_b2.post_prune_bytes)
            self.assertGreater(dec_b2.post_prune_bytes, 0)
            if TAR_BIN and ZSTD_BIN:
                self.assertGreater(dec_b2.post_prune_zstd_bytes, 0)

            # Simulate Actions cache save snapshot -> restore into a fresh directory.
            saved_snapshot = tmp / "saved_snapshot"
            shutil.copytree(ccache_b1, saved_snapshot)

            # Run 3 (identical sources on fresh restore): 100% cache hit!
            restored_r3 = tmp / "ccache_run3"
            shutil.copytree(saved_snapshot, restored_r3)
            env_r3 = {**os.environ, "CCACHE_DIR": str(restored_r3)}
            self._zero_stats(env_r3)
            self._compile(keep1, tmp / "keep1.o", env_r3)
            self._compile(keep2, tmp / "keep2.o", env_r3)
            s_r3 = policy.read_ccache_stats(CCACHE_BIN, env=env_r3)
            assert s_r3 is not None
            self.assertEqual((s_r3.hits, s_r3.misses), (2, 0))

            # Run 4 (small change to keep1 -> 1 miss, below default min_misses=20 -> skips save
            # while still measuring pre/post/zstd sizes).
            restored_r4 = tmp / "ccache_run4"
            shutil.copytree(saved_snapshot, restored_r4)
            env_r4 = {**os.environ, "CCACHE_DIR": str(restored_r4)}
            keep1.write_text("int keep1(void) { return 101; }\n", encoding="utf-8")
            self._zero_stats(env_r4)
            r4_start = int(time.time())
            self._compile(keep1, tmp / "keep1.o", env_r4)
            self._compile(keep2, tmp / "keep2.o", env_r4)
            dec_r4 = policy.prune_and_decide(
                preset="linux-gcc-debug",
                ccache_dir=restored_r4,
                ref="refs/heads/main",
                allow_json='{"linux-gcc-debug": 500000000}',
                matched_key="ccache-linux-gcc-debug-b2",
                build_start_epoch=r4_start,
                ccache_bin=CCACHE_BIN,
                env=env_r4,
            )
            self.assertFalse(dec_r4.should_save)
            self.assertEqual(dec_r4.reason, "below-threshold")
            self.assertEqual((dec_r4.hits, dec_r4.misses), (1, 1))
            self.assertGreater(dec_r4.pre_prune_bytes, 0)
            self.assertGreater(dec_r4.post_prune_bytes, 0)

            # Run 5 (revert keep1 back to Build 2 on fresh restore from saved snapshot): 100% hit!
            restored_r5 = tmp / "ccache_run5"
            shutil.copytree(saved_snapshot, restored_r5)
            env_r5 = {**os.environ, "CCACHE_DIR": str(restored_r5)}
            keep1.write_text("int keep1(void) { return 1; }\n", encoding="utf-8")
            self._zero_stats(env_r5)
            self._compile(keep1, tmp / "keep1.o", env_r5)
            self._compile(keep2, tmp / "keep2.o", env_r5)
            s_r5 = policy.read_ccache_stats(CCACHE_BIN, env=env_r5)
            assert s_r5 is not None
            self.assertEqual((s_r5.hits, s_r5.misses), (2, 0))

    def test_filtered_build_never_prunes_or_saves(self) -> None:
        assert CCACHE_BIN is not None
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            ccache_dir = tmp / ".ccache"
            env = {**os.environ, "CCACHE_DIR": str(ccache_dir)}
            keep_c = tmp / "keep.c"
            unbuilt_c = tmp / "unbuilt.c"
            keep_c.write_text("int keep_f(void) { return 1; }\n", encoding="utf-8")
            unbuilt_c.write_text("int unbuilt_f(void) { return 2; }\n", encoding="utf-8")

            self._compile(keep_c, tmp / "keep.o", env)
            self._compile(unbuilt_c, tmp / "unbuilt.o", env)
            self._backdate_ccache(ccache_dir, seconds_ago=3600)

            self._zero_stats(env)
            build_start = int(time.time())
            self._compile(keep_c, tmp / "keep.o", env)

            dec = policy.prune_and_decide(
                preset="linux-gcc-debug",
                ccache_dir=ccache_dir,
                ref="refs/heads/main",
                allow_json='{"linux-gcc-debug": 500000000}',
                matched_key="",
                build_start_epoch=build_start,
                ctest_filter="^launch\\.",
                ccache_bin=CCACHE_BIN,
                env=env,
            )
            self.assertFalse(dec.should_save)
            self.assertEqual(dec.reason, "filtered-build")
            self.assertEqual(dec.evict_age, "none")
            self.assertEqual(dec.pre_prune_bytes, dec.post_prune_bytes)

            # Confirm unbuilt.c was NOT evicted.
            self._zero_stats(env)
            self._compile(unbuilt_c, tmp / "unbuilt.o", env)
            s_unbuilt = policy.read_ccache_stats(CCACHE_BIN, env=env)
            assert s_unbuilt is not None
            self.assertEqual((s_unbuilt.hits, s_unbuilt.misses), (1, 0))


if __name__ == "__main__":
    unittest.main()
