#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Tests of scripts/ci_cache_policy.py: unified ccache + MSYS2 budget planning,
strict pagination/usage validation, stride-free Tier 2 scheduling, local pruning,
raw/zstd size measurement, upload gating, and real ccache lifecycle behavior.

    python3 -S tests/scripts/test_ci_cache_policy.py
"""

from __future__ import annotations

import contextlib
from datetime import datetime, timezone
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
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts" / "ci_cache_policy.py"
sys.path.insert(0, str(SCRIPT.parent))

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


def _ccache_supports_evict_older_than(ccache_bin: str | None) -> bool:
    if not ccache_bin:
        return False
    with tempfile.TemporaryDirectory() as td:
        env = {**os.environ, "CCACHE_DIR": str(Path(td) / ".ccache")}
        try:
            proc = subprocess.run(
                [ccache_bin, "--evict-older-than", "365d"],
                env=env,
                capture_output=True,
                text=True,
                stdin=subprocess.DEVNULL,
            )
            return proc.returncode == 0
        except OSError:
            return False


CCACHE_BIN = shutil.which("ccache")
CCACHE_SUPPORTS_EVICT = _ccache_supports_evict_older_than(CCACHE_BIN)
C_COMPILER = _find_c_compiler()
ZSTD_BIN = shutil.which("zstd")
TAR_BIN = shutil.which("tar")

MAIN_SHA = "a" * 40
OLD_SHA = "b" * 40
NOW_EPOCH = 1_760_000_000.0
MSYS2_REL_HASH = policy.MSYS2_DEFAULT_PKG_HASHES["release"]
MSYS2_CTRL_HASH = policy.MSYS2_DEFAULT_PKG_HASHES["control"]


def _iso_days_ago(days: float) -> str:
    return datetime.fromtimestamp(NOW_EPOCH - days * 86400.0, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.0000000Z")


def _cache_entry(
    cid: int,
    key: str,
    size_in_bytes: int,
    *,
    ref: str = "refs/heads/main",
    age_days: float = 1.0,
    accessed_days: float = 0.05,
    version: str = "v1hash",
) -> dict[str, object]:
    return {
        "id": cid,
        "key": key,
        "ref": ref,
        "version": version,
        "size_in_bytes": size_in_bytes,
        "created_at": _iso_days_ago(age_days),
        "last_accessed_at": _iso_days_ago(accessed_days),
    }


def _make_non_ccache_main_entries(start_id: int = 1000, size_each: int = 150_000_000) -> list[dict[str, object]]:
    return [
        _cache_entry(start_id + idx, f"{prefixes[0]}v1-fixture", size_each, age_days=1.0)
        for idx, (_name, prefixes, _est) in enumerate(policy.NON_CCACHE_RESERVES)
    ]


def _make_msys2_main_entries(
    *,
    release_size: int | None = 380_000_000,
    control_size: int | None = 380_000_000,
    release_img: str = "20261220.1",
    control_img: str = "20261220.1",
    release_age: float = 2.0,
    control_age: float = 2.0,
    start_id: int = 2000,
) -> list[dict[str, object]]:
    out: list[dict[str, object]] = []
    if release_size is not None:
        out.append(
            _cache_entry(
                start_id,
                f"msys64-ucrt64-v1-{release_img}-{MSYS2_REL_HASH}",
                release_size,
                age_days=release_age,
            )
        )
    if control_size is not None:
        out.append(
            _cache_entry(
                start_id + 1,
                f"msys64-ucrt64-v1-{control_img}-{MSYS2_CTRL_HASH}",
                control_size,
                age_days=control_age,
            )
        )
    return out


def _make_ccache_main_entries(
    sizes: dict[str, int],
    ages_days: dict[str, float] | None = None,
    *,
    cpp_hashes: dict[str, str] | None = None,
    start_id: int = 1,
) -> list[dict[str, object]]:
    ages = ages_days or {}
    hashes = cpp_hashes or {}
    out: list[dict[str, object]] = []
    for idx, preset in enumerate(policy.PRESET_ORDER):
        if preset not in sizes:
            continue
        suffix = hashes.get(preset, "oldhash000000000")
        out.append(
            _cache_entry(
                start_id + idx,
                f"ccache-{preset}-comp1234-{suffix}",
                sizes[preset],
                age_days=ages.get(preset, 2.0),
            )
        )
    return out


def _write_fake_ccache(directory: Path, body: str) -> Path:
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
        self.assertEqual(policy.compute_threshold(343), 20)
        self.assertEqual(policy.compute_threshold(725), 37)
        self.assertEqual(policy.compute_threshold(2792), 60)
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

    def test_parse_print_stats_and_human_stats(self) -> None:
        stats = policy.parse_print_stats(
            "direct_cache_hit\t680\npreprocessed_cache_hit\t8\ncache_miss\t37\n"
            "cache_size_kibibyte\t512000\nmax_cache_size_kibibyte\t819200\n"
        )
        assert stats is not None
        self.assertEqual((stats.direct_hits, stats.preprocessed_hits, stats.misses, stats.cacheable), (680, 8, 37, 725))
        self.assertIsNone(policy.parse_print_stats("direct_cache_hit\t10\n"))

        v4 = policy.parse_human_stats(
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
        assert v4 is not None
        self.assertEqual((v4.direct_hits, v4.preprocessed_hits, v4.misses), (680, 8, 37))

        v4_zero = policy.parse_human_stats("Local storage:\n  Cache size (GiB): 0.0 / 5.0 ( 0.00%)\n")
        assert v4_zero is not None
        self.assertEqual((v4_zero.hits, v4_zero.misses, v4_zero.cacheable), (0, 0, 0))

        v3 = policy.parse_human_stats(
            "cache hit (direct) 320\ncache hit (preprocessed) 3\ncache miss 20\n"
            "cache size 400.0 MB\nmax cache size 800.0 MB\n"
        )
        assert v3 is not None
        self.assertEqual((v3.direct_hits, v3.preprocessed_hits, v3.misses), (320, 3, 20))
        self.assertIsNone(policy.parse_human_stats("not ccache output"))


class PlanBudgetTests(unittest.TestCase):
    def _steady_state_8184mb(
        self,
        *,
        cpp_hashes: dict[str, str] | None = None,
        ages_days: dict[str, float] | None = None,
        msys2_release_size: int | None = 380_000_000,
        msys2_control_size: int | None = 380_000_000,
        msys2_release_img: str = "20261220.1",
        msys2_control_img: str = "20261220.1",
        msys2_release_age: float = 2.0,
        msys2_control_age: float = 2.0,
        exclude_presets: set[str] | None = None,
    ) -> tuple[list[dict[str, object]], int]:
        """Build a realistic 8.184 GB cache inventory (9 non-ccache + 2 MSYS2 + 9 ccache).

        Total = 8,184,000,000 B -> remaining after 200 MB safety margin = 1,616,000,000 B.
        `linux-gcc-control` is 1,869,000,000 B.
        """
        msys2 = _make_msys2_main_entries(
            release_size=msys2_release_size,
            control_size=msys2_control_size,
            release_img=msys2_release_img,
            control_img=msys2_control_img,
            release_age=msys2_release_age,
            control_age=msys2_control_age,
        )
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
        for ex in exclude_presets or ():
            ccache_sizes.pop(ex, None)
        ccaches = _make_ccache_main_entries(ccache_sizes, ages_days, cpp_hashes=cpp_hashes)
        # 9 non-MSYS2 non-ccache caches totaling 1,355,000,000 B -> 1.355 + 0.760 + 6.069 = 8.184 GB
        non_ccache = _make_non_ccache_main_entries(size_each=150_555_555)
        non_ccache[0]["size_in_bytes"] = int(non_ccache[0]["size_in_bytes"]) + 5
        all_caches = non_ccache + msys2 + ccaches
        total = sum(int(c["size_in_bytes"]) for c in all_caches)
        if not exclude_presets and msys2_release_size == 380_000_000 and msys2_control_size == 380_000_000:
            self.assertEqual(total, 8_184_000_000)
        return all_caches, total

    def test_over_budget_12580mb_returns_empty_for_ccache_and_msys2(self) -> None:
        caches, base_total = self._steady_state_8184mb()
        caches.append(_cache_entry(9999, "ccache-linux-gcc-control-old", 12_580_000_000 - base_total, ref="refs/pull/999/merge"))
        plan = policy.compute_budget_plan(
            caches=caches,
            usage_bytes=12_580_000_000,
            usage_count=len(caches),
            now_epoch=NOW_EPOCH,
            cpp_hash="newhash123456789",
            run_number=10,
        )
        self.assertEqual(plan.allow_map, {})
        self.assertEqual(plan.msys2_allow_map, {})
        self.assertFalse(plan.msys2_allow_release)
        self.assertFalse(plan.msys2_allow_control)
        self.assertEqual(plan.reason, "over-budget")
        self.assertLess(plan.remaining_budget_bytes, 0)

    def test_disappeared_linux_gcc_control_recovers_1869mb_cache(self) -> None:
        # Case 1: Only linux-gcc-control disappeared -> remaining = 3.485 GB (with 200 MB safety margin).
        caches_missing_ctrl, total_missing_ctrl = self._steady_state_8184mb(exclude_presets={"linux-gcc-control"})
        self.assertEqual(total_missing_ctrl, 6_315_000_000)
        plan1 = policy.compute_budget_plan(
            caches=caches_missing_ctrl,
            usage_bytes=total_missing_ctrl,
            usage_count=len(caches_missing_ctrl),
            now_epoch=NOW_EPOCH,
            cpp_hash="recover000000001",
            run_number=1,
        )
        self.assertEqual(plan1.remaining_budget_bytes, 3_485_000_000)
        self.assertEqual(plan1.allow_map["linux-gcc-control"], 2_100_000_000)
        self.assertLessEqual(
            sum(plan1.allow_map.values()) + sum(plan1.msys2_allow_map.values()),
            plan1.remaining_budget_bytes,
        )

        # Case 2: Disappeared linux-gcc-control with tight 2.05 GB remaining (< 2.10 GB hard_cap,
        # >= 75% * 2.10 GB = 1.575 GB): synced MSYS2 and unsaved ccache alternate 50/50 so both
        # MSYS2 recovery and linux-gcc-control 2.05 GB cold recovery succeed across runs!
        caches_205 = [dict(c) for c in caches_missing_ctrl]
        pad_205 = (10_000_000_000 - policy.DEFAULT_SAFETY_MARGIN_BYTES - 2_050_000_000) - total_missing_ctrl
        caches_205[0]["size_in_bytes"] = int(caches_205[0]["size_in_bytes"]) + pad_205
        total_205 = sum(int(c["size_in_bytes"]) for c in caches_205)
        plan_205 = None
        msys2_runs_205 = 0
        control_runs_205 = 0
        for run_num in range(40):
            p = policy.compute_budget_plan(
                caches=caches_205,
                usage_bytes=total_205,
                usage_count=len(caches_205),
                now_epoch=NOW_EPOCH,
                cpp_hash="recover000000002",
                run_number=run_num,
            )
            self.assertEqual(p.remaining_budget_bytes, 2_050_000_000)
            if p.allow_map.get("linux-gcc-control") == 2_050_000_000:
                control_runs_205 += 1
                if plan_205 is None:
                    plan_205 = p
            if p.msys2_allow_release and p.msys2_allow_control:
                msys2_runs_205 += 1
        assert plan_205 is not None
        self.assertGreaterEqual(control_runs_205, 10, "linux-gcc-control must recover ~50% of runs at 2.05 GB free")
        self.assertGreaterEqual(msys2_runs_205, 10, "synced MSYS2 must also get ~50% of runs at 2.05 GB free")

        # Case 2b: Undersized Tier 1b cold grant (8.165 GB used, remaining 1.635 GB >= 75% * 2.1 GB
        # but < 1.869 GB real size) must NOT starve synced MSYS2 to 0/102 across 102 consecutive runs!
        caches_8165 = [dict(c) for c in caches_missing_ctrl]
        extra_8165 = 8_165_000_000 - total_missing_ctrl
        # Simulate 3 stale old-generation entries totaling extra_8165
        for idx in range(3):
            chunk = extra_8165 // 3 + (extra_8165 % 3 if idx == 0 else 0)
            caches_8165.append(_cache_entry(8800 + idx, f"ccache-linux-gcc-debug-oldgen-{idx}", chunk, age_days=4.0))
        total_8165 = sum(int(c["size_in_bytes"]) for c in caches_8165)
        self.assertEqual(total_8165, 8_165_000_000)
        msys2_both_8165 = 0
        for run_num in range(1, 103):
            p = policy.compute_budget_plan(
                caches=caches_8165,
                usage_bytes=total_8165,
                usage_count=len(caches_8165),
                now_epoch=NOW_EPOCH,
                cpp_hash="undersized000001",
                run_number=run_num,
            )
            self.assertEqual(p.remaining_budget_bytes, 1_635_000_000)
            self.assertLessEqual(
                sum(p.allow_map.values()) + sum(p.msys2_allow_map.values()),
                p.remaining_budget_bytes,
            )
            if p.msys2_allow_release and p.msys2_allow_control:
                msys2_both_8165 += 1
        self.assertGreaterEqual(msys2_both_8165, 35, f"MSYS2 starved under undersized cold grant: {msys2_both_8165}/102")

        # Case 3: All caches disappeared (empty repo) -> linux-gcc-control gets full hard_cap.
        plan2 = policy.compute_budget_plan(
            caches=[],
            usage_bytes=0,
            usage_count=0,
            now_epoch=NOW_EPOCH,
            cpp_hash="coldall000000001",
            run_number=1,
        )
        self.assertGreaterEqual(plan2.remaining_budget_bytes, 6_930_000_000)
        self.assertEqual(plan2.allow_map["linux-gcc-control"], 2_100_000_000)
        self.assertLessEqual(
            sum(plan2.allow_map.values()) + sum(plan2.msys2_allow_map.values()),
            plan2.remaining_budget_bytes,
        )

        # Prove prune_and_decide admits a 1.869 GB pruned cache under all 3 plans (no size-cap-exceeded!).
        for label, plan in (
            ("only-control-missing", plan1),
            ("tight-2050mb-free", plan_205),
            ("all-caches-missing", plan2),
        ):
            with self.subTest(label=label), tempfile.TemporaryDirectory() as td:
                tmp = Path(td)
                ccache_dir = tmp / ".ccache"
                ccache_dir.mkdir()
                fake_bin = _write_fake_ccache(
                    tmp,
                    "import sys\n"
                    "if sys.argv[1:] == ['--print-stats']:\n"
                    "    print('direct_cache_hit\\t0\\npreprocessed_cache_hit\\t0\\ncache_miss\\t1200')\n",
                )
                with (
                    mock.patch.object(policy, "dir_size_bytes", return_value=1_869_000_000),
                    mock.patch.object(policy, "measure_zstd_tar_bytes", return_value=1_869_000_000),
                ):
                    dec = policy.prune_and_decide(
                        preset="linux-gcc-control",
                        ccache_dir=ccache_dir,
                        ref="refs/heads/main",
                        allow_json=json.dumps(plan.allow_map),
                        matched_key="",
                        build_start_epoch=1000,
                        now_epoch=1200,
                        ccache_bin=str(fake_bin),
                    )
                self.assertTrue(dec.should_save, f"{label}: {dec}")
                self.assertEqual(dec.reason, "cold-restore")

    def test_existing_generation_growth_and_tier3_compiler_upgrade_grants(self) -> None:
        # 1. Existing 600 MB -> 720 MB (windows-mingw-release) and 1,500 MB -> 1,869 MB (linux-gcc-control)
        # with 3.02 GB free both receive hard_cap grants (860 MB and 2,100 MB) and save cleanly!
        non_ccache = _make_non_ccache_main_entries(size_each=100_000_000)  # 0.90 GB
        msys2 = _make_msys2_main_entries(release_size=380_000_000, control_size=380_000_000)  # 0.76 GB
        ccaches = _make_ccache_main_entries(
            {
                "windows-mingw-release": 600_000_000,
                "windows-mingw-control": 350_000_000,
                "linux-gcc-control": 1_500_000_000,
                "linux-clang-asan": 500_000_000,
                "linux-clang-tsan": 500_000_000,
                "linux-gcc-debug": 500_000_000,
                "linux-gcc-release": 450_000_000,
                "linux-gcc-static": 360_000_000,
                "linux-oldest-cmake": 360_000_000,
            }
        )
        all_caches = non_ccache + msys2 + ccaches
        total = sum(int(c["size_in_bytes"]) for c in all_caches)
        self.assertEqual(total, 6_780_000_000)  # remaining = 10.0 - 6.78 - 0.20 = 3.02 GB

        admitted_wmr_720 = False
        admitted_ctrl_1869 = False
        for run_num in range(30):
            plan = policy.compute_budget_plan(
                caches=all_caches,
                usage_bytes=total,
                usage_count=len(all_caches),
                now_epoch=NOW_EPOCH,
                cpp_hash="growthhash000001",
                run_number=run_num,
            )
            self.assertEqual(plan.remaining_budget_bytes, 3_020_000_000)
            if plan.allow_map.get("windows-mingw-release", 0) >= 720_000_000:
                admitted_wmr_720 = True
            if plan.allow_map.get("linux-gcc-control", 0) >= 1_869_000_000:
                admitted_ctrl_1869 = True
            self.assertLessEqual(
                sum(plan.allow_map.values()) + sum(plan.msys2_allow_map.values()),
                plan.remaining_budget_bytes,
            )
        self.assertTrue(admitted_wmr_720, "600 MB -> 720 MB growth must be granted up to 860 MB hard_cap")
        self.assertTrue(admitted_ctrl_1869, "1500 MB -> 1869 MB growth must be granted up to 2100 MB hard_cap")

        # 2. All 9 presets growing from 50% of hard_cap -> 80% of hard_cap each receive >= 80% hard_cap grant.
        half_sizes = {p: hard_cap // 2 for p, (hard_cap, _) in policy.PRESET_SPECS.items()}
        half_caches = _make_non_ccache_main_entries(size_each=50_000_000) + msys2 + _make_ccache_main_entries(half_sizes)
        half_total = sum(int(c["size_in_bytes"]) for c in half_caches)
        covered_80: set[str] = set()
        for run_num in range(30):
            p_half = policy.compute_budget_plan(
                caches=half_caches,
                usage_bytes=half_total,
                usage_count=len(half_caches),
                now_epoch=NOW_EPOCH,
                cpp_hash="halfgrowth000001",
                run_number=run_num,
            )
            for preset, grant in p_half.allow_map.items():
                hard_cap, _ = policy.PRESET_SPECS[preset]
                if grant >= (hard_cap * 80) // 100:
                    covered_80.add(preset)
        self.assertEqual(covered_80, set(policy.PRESET_ORDER))

        # 3. Same cpp_hash compiler upgrade: all 9 presets match -<cpp_hash>, placed in Tier 3 (NOT dropped!),
        # so they still receive grants when budget remains.
        same_hash = "samehash00000001"
        t3_caches = _make_non_ccache_main_entries(size_each=50_000_000) + msys2 + _make_ccache_main_entries(
            half_sizes, cpp_hashes={p: same_hash for p in policy.PRESET_ORDER}
        )
        t3_total = sum(int(c["size_in_bytes"]) for c in t3_caches)
        plan_t3 = policy.compute_budget_plan(
            caches=t3_caches,
            usage_bytes=t3_total,
            usage_count=len(t3_caches),
            now_epoch=NOW_EPOCH,
            cpp_hash=same_hash,
            run_number=5,
        )
        self.assertEqual(set(plan_t3.skipped_exact_hit), set(policy.PRESET_ORDER))
        self.assertEqual(plan_t3.reason, "ok")
        self.assertGreater(len(plan_t3.allow_map), 0, "Tier 3 exact-hit presets must still get grants for compiler updates")

    def test_msys2_unified_budget_never_exceeds_10gb_and_promotes_missing_or_diverged(self) -> None:
        # Scenario A: 8.184 GB with existing old-R (720 MB) and old-C (720 MB) -> total admitted
        # ccache + MSYS2 saves NEVER pushes projected usage over decimal 10 GB.
        caches, base = self._steady_state_8184mb(msys2_release_size=720_000_000, msys2_control_size=720_000_000)
        # Adjust non-ccache so exact total is 8,184,000,000 B.
        diff = base - 8_184_000_000
        per_adj = diff // 9
        rem = diff - per_adj * 9
        for i in range(9):
            caches[i]["size_in_bytes"] = int(caches[i]["size_in_bytes"]) - per_adj - (rem if i == 0 else 0)
        total = sum(int(c["size_in_bytes"]) for c in caches)
        self.assertEqual(total, 8_184_000_000)

        seen_msys2_allowed = False
        for run_num in range(30):
            plan = policy.compute_budget_plan(
                caches=caches,
                usage_bytes=total,
                usage_count=len(caches),
                now_epoch=NOW_EPOCH,
                cpp_hash="msys2hash0000001",
                run_number=run_num,
            )
            admitted_total = sum(plan.allow_map.values()) + sum(plan.msys2_allow_map.values())
            self.assertLessEqual(
                plan.current_used_bytes + admitted_total + plan.dynamic_reserve_bytes + policy.DEFAULT_SAFETY_MARGIN_BYTES,
                policy.DEFAULT_BUDGET_BYTES,
                f"run_number={run_num} exceeded 10 GB!",
            )
            if plan.msys2_allow_map:
                seen_msys2_allowed = True
        self.assertTrue(seen_msys2_allowed, "synced MSYS2 slots should still rotate into Tier 2 budget")

        # Scenario B: One MSYS2 variant missing (control absent, release present) -> control promoted to Tier 1.
        caches_one_missing, total_one_missing = self._steady_state_8184mb(msys2_control_size=None)
        plan_missing = policy.compute_budget_plan(
            caches=caches_one_missing,
            usage_bytes=total_one_missing,
            usage_count=len(caches_one_missing),
            now_epoch=NOW_EPOCH,
            cpp_hash="msys2hash0000002",
            run_number=7,
        )
        self.assertTrue(plan_missing.msys2_allow_control)
        self.assertEqual(plan_missing.msys2_allow_map["msys2-control"], 390_000_000)
        self.assertEqual(plan_missing.msys2_max_control, 390_000_000)
        self.assertLessEqual(
            plan_missing.current_used_bytes
            + sum(plan_missing.allow_map.values())
            + sum(plan_missing.msys2_allow_map.values())
            + plan_missing.dynamic_reserve_bytes
            + policy.DEFAULT_SAFETY_MARGIN_BYTES,
            policy.DEFAULT_BUDGET_BYTES,
        )

        # Scenario C: Runner image version mismatch between release (older) and control (newer) ->
        # lagging release variant promoted to Tier 1 and guaranteed a slot within 10 GB.
        caches_div, total_div = self._steady_state_8184mb(
            msys2_release_img="20261201.1",
            msys2_control_img="20261228.1",
            msys2_release_age=5.0,
            msys2_control_age=0.2,
        )
        plan_div = policy.compute_budget_plan(
            caches=caches_div,
            usage_bytes=total_div,
            usage_count=len(caches_div),
            now_epoch=NOW_EPOCH,
            cpp_hash="msys2hash0000003",
            run_number=11,
        )
        self.assertTrue(plan_div.msys2_allow_release)
        self.assertEqual(plan_div.msys2_allow_map["msys2-release"], 390_000_000)
        self.assertEqual(plan_div.msys2_max_release, 390_000_000)
        self.assertLessEqual(
            plan_div.current_used_bytes
            + sum(plan_div.allow_map.values())
            + sum(plan_div.msys2_allow_map.values())
            + plan_div.dynamic_reserve_bytes
            + policy.DEFAULT_SAFETY_MARGIN_BYTES,
            policy.DEFAULT_BUDGET_BYTES,
        )

        # Scenario D: Multi-run ccache saturation NEVER exhausts the 2 x 390 MB MSYS2 recovery headroom!
        # Starting at 8.184 GB (remaining = 1.616 GB -> 780 MB MSYS2 reserved first -> 0.836 GB for Tier 2),
        # even after ccache uploads consume the entire admitted Tier 2 budget on runs 1..2, runs 3..102
        # still keep BOTH msys2-release and msys2-control recoverable without exceeding 10 GB.
        sim_caches, sim_total = self._steady_state_8184mb()
        next_id = 7000
        for run_num in range(1, 103):
            sim_plan = policy.compute_budget_plan(
                caches=sim_caches,
                usage_bytes=sim_total,
                usage_count=len(sim_caches),
                now_epoch=NOW_EPOCH,
                cpp_hash=f"simhash{run_num:09d}",
                run_number=run_num,
            )
            self.assertTrue(sim_plan.msys2_allow_release, f"run {run_num} lost msys2-release recovery slot")
            self.assertTrue(sim_plan.msys2_allow_control, f"run {run_num} lost msys2-control recovery slot")
            self.assertGreaterEqual(sim_plan.msys2_max_release, 390_000_000)
            self.assertGreaterEqual(sim_plan.msys2_max_control, 390_000_000)
            self.assertLessEqual(
                sim_total
                + sum(sim_plan.allow_map.values())
                + sum(sim_plan.msys2_allow_map.values())
                + policy.DEFAULT_SAFETY_MARGIN_BYTES,
                policy.DEFAULT_BUDGET_BYTES,
            )
            # Simulate every admitted ccache preset actually uploading its full granted bytes.
            for preset, granted in sim_plan.allow_map.items():
                sim_caches.append(
                    _cache_entry(next_id, f"ccache-{preset}-comp1234-simhash{run_num:09d}", granted, age_days=0.01)
                )
                sim_total += granted
                next_id += 1

    def _live_main_21_caches_8190mb(self) -> tuple[list[dict[str, object]], int]:
        """Build the 21-entry `refs/heads/main` baseline totaling 8,190,256,915 B.

        Includes all 9 non-ccache reserves, 1 extra main entry, both synced MSYS2 slots,
        and all 9 ccache lineages with legacy unpruned sizes (including 583 MB Windows
        Release and 1,869 MB `linux-gcc-control`).
        """
        msys2 = _make_msys2_main_entries(release_size=380_000_000, control_size=380_000_000)
        ccaches = _make_ccache_main_entries(
            {
                "windows-mingw-release": 583_000_000,
                "windows-mingw-control": 450_000_000,
                "linux-gcc-control": 1_869_000_000,
                "linux-clang-asan": 700_000_000,
                "linux-clang-tsan": 700_000_000,
                "linux-gcc-debug": 550_000_000,
                "linux-gcc-release": 500_000_000,
                "linux-gcc-static": 380_000_000,
                "linux-oldest-cmake": 380_000_000,
            }
        )
        non_ccache = _make_non_ccache_main_entries(size_each=130_000_000)
        extra_main_bytes = 8_190_256_915 - sum(int(c["size_in_bytes"]) for c in non_ccache + msys2 + ccaches)
        extra_main = [_cache_entry(1099, "main-extra-misc-v1", extra_main_bytes, age_days=1.0)]
        main_21 = non_ccache + extra_main + msys2 + ccaches
        self.assertEqual(len(main_21), 21)
        total = sum(int(c["size_in_bytes"]) for c in main_21)
        self.assertEqual(total, 8_190_256_915)
        return main_21, total

    def test_pruned_recovery_admission_counterfactuals_and_budget_safety(self) -> None:
        main_21, total_8190 = self._live_main_21_caches_8190mb()

        # 12 non-main PR caches totaling 946,679,059 B -> 9,136,935,974 B partial-expiry state.
        pr_total = 946_679_059
        pr_base, pr_rem = divmod(pr_total, 12)
        non_main_12 = [
            _cache_entry(
                4000 + i,
                f"pr-cache-{i}",
                pr_base + (pr_rem if i == 0 else 0),
                ref=f"refs/pull/{900 + i}/merge",
                age_days=1.5,
            )
            for i in range(12)
        ]
        caches_9137 = main_21 + non_main_12
        total_9137 = sum(int(c["size_in_bytes"]) for c in caches_9137)
        self.assertEqual(total_9137, 9_136_935_974)

        # 1. Over-budget live snapshot (10,438,802,395 B with 3 old 1531643... entries): 0 saves.
        old_total = 10_438_802_395 - total_9137
        old_base, old_rem = divmod(old_total, 3)
        old_3 = [
            _cache_entry(
                5000 + i,
                f"ccache-linux-gcc-control-1531643{i:02d}",
                old_base + (old_rem if i == 0 else 0),
                age_days=6.5,
            )
            for i in range(3)
        ]
        caches_10439 = caches_9137 + old_3
        total_10439 = sum(int(c["size_in_bytes"]) for c in caches_10439)
        self.assertEqual(total_10439, 10_438_802_395)
        plan_over = policy.compute_budget_plan(
            caches=caches_10439,
            usage_bytes=total_10439,
            usage_count=len(caches_10439),
            now_epoch=NOW_EPOCH,
            cpp_hash="liveover00000001",
            run_number=50,
        )
        self.assertEqual(plan_over.allow_map, {})
        self.assertEqual(plan_over.msys2_allow_map, {})
        self.assertEqual(plan_over.reason, "over-budget")
        self.assertLess(plan_over.remaining_budget_bytes, 0)

        # 2. 9,136,935,974 B partial-expiry counterfactual: remaining after 200 MB safety margin is
        # 663,064,026 B; 1 synced MSYS2 slot (390 MB) leaves 273,064,026 B. Under tight headroom
        # (< 350 MB) with both Windows presets stale and non-Windows < 5d old, Windows presets are
        # protected (pairing both on 50% WEYL_PHI runs and granting full 273,064,026 B on the
        # other 50%) while linux-gcc-control (350 MB floor) is never falsely admitted.
        seen_windows: set[str] = set()
        seen_single = False
        seen_pair = False
        tight_win_grant: int | None = None
        for run_num in range(1, 25):
            p = policy.compute_budget_plan(
                caches=caches_9137,
                usage_bytes=total_9137,
                usage_count=len(caches_9137),
                now_epoch=NOW_EPOCH,
                cpp_hash="partialexp000001",
                run_number=run_num,
            )
            self.assertEqual(p.reason, "ok")
            self.assertEqual(p.remaining_budget_bytes, 663_064_026)
            self.assertEqual(p.msys2_allow_map, {"msys2-release": 390_000_000})
            self.assertIn(len(p.allow_map), (1, 2))
            self.assertEqual(sum(p.allow_map.values()), 273_064_026)
            self.assertTrue(
                set(p.allow_map.keys()).issubset({"windows-mingw-release", "windows-mingw-control"}),
                f"unexpected non-Windows grant while Windows stale: {p.allow_map}",
            )
            self.assertLessEqual(
                p.current_used_bytes
                + sum(p.allow_map.values())
                + sum(p.msys2_allow_map.values())
                + p.dynamic_reserve_bytes
                + policy.DEFAULT_SAFETY_MARGIN_BYTES,
                policy.DEFAULT_BUDGET_BYTES,
            )
            seen_windows.update(p.allow_map.keys())
            if len(p.allow_map) == 1:
                seen_single = True
                if "windows-mingw-release" in p.allow_map:
                    tight_win_grant = p.allow_map["windows-mingw-release"]
            else:
                seen_pair = True
        self.assertEqual(seen_windows, {"windows-mingw-release", "windows-mingw-control"})
        self.assertTrue(seen_single and seen_pair, "expected both full-grant and paired tight-budget runs")
        assert tight_win_grant == 273_064_026

        # 3. 8,190,256,915 B 1-gen steady-state counterfactual: remaining after 200 MB safety margin
        # is 1,609,743,085 B; 2 synced MSYS2 slots (780 MB) leave 829,743,085 B. ALL 9 presets
        # including linux-gcc-control (legacy 1,869 MB, pruned 269.4 MB) rotate without starvation
        # across strides 1/2/4/7/9/18 and never exceed decimal 10 GB.
        tight_ctrl_grant: int | None = None
        for stride in (1, 2, 4, 7, 9, 18):
            seen_all: set[str] = set()
            for step in range(60):
                p = policy.compute_budget_plan(
                    caches=main_21,
                    usage_bytes=total_8190,
                    usage_count=len(main_21),
                    now_epoch=NOW_EPOCH,
                    cpp_hash="steady8190000001",
                    run_number=1 + step * stride,
                )
                self.assertEqual(p.reason, "ok")
                self.assertEqual(p.remaining_budget_bytes, 1_609_743_085)
                self.assertEqual(
                    p.msys2_allow_map,
                    {"msys2-release": 390_000_000, "msys2-control": 390_000_000},
                )
                self.assertLessEqual(
                    p.current_used_bytes
                    + sum(p.allow_map.values())
                    + sum(p.msys2_allow_map.values())
                    + p.dynamic_reserve_bytes
                    + policy.DEFAULT_SAFETY_MARGIN_BYTES,
                    policy.DEFAULT_BUDGET_BYTES,
                )
                seen_all.update(p.allow_map.keys())
                if "linux-gcc-control" in p.allow_map and tight_ctrl_grant is None:
                    tight_ctrl_grant = p.allow_map["linux-gcc-control"]
            self.assertEqual(seen_all, set(policy.PRESET_ORDER), f"stride={stride} starved: {set(policy.PRESET_ORDER) - seen_all}")
        assert tight_ctrl_grant is not None
        self.assertGreaterEqual(tight_ctrl_grant, 269_400_000)
        self.assertLessEqual(tight_ctrl_grant, 829_743_085)

        # 4. Downstream prune-and-decide safety under tight grants: unpruned/grown candidates exceeding
        # `grant` are strictly rejected (`size-cap-exceeded`), while real pruned snapshots save cleanly.
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            ccache_dir = tmp / ".ccache"
            ccache_dir.mkdir()
            fake_bin = _write_fake_ccache(
                tmp,
                "import sys\n"
                "if sys.argv[1:] == ['--print-stats']:\n"
                "    print('direct_cache_hit\\t500\\npreprocessed_cache_hit\\t0\\ncache_miss\\t80')\n",
            )
            cases = [
                ("win-unpruned-583mb-rejected", "windows-mingw-release", tight_win_grant, 583_000_000, False, "size-cap-exceeded"),
                ("win-grown-400mb-rejected", "windows-mingw-release", tight_win_grant, 400_000_000, False, "size-cap-exceeded"),
                ("win-pruned-53.7mb-saved", "windows-mingw-release", tight_win_grant, 53_700_000, True, "miss-threshold"),
                ("ctrl-unpruned-1869mb-rejected", "linux-gcc-control", tight_ctrl_grant, 1_869_000_000, False, "size-cap-exceeded"),
                ("ctrl-pruned-269.4mb-saved", "linux-gcc-control", tight_ctrl_grant, 269_400_000, True, "miss-threshold"),
            ]
            for label, preset, grant, measured_zstd, exp_save, exp_reason in cases:
                with (
                    self.subTest(label=label),
                    mock.patch.object(policy, "dir_size_bytes", return_value=measured_zstd * 2),
                    mock.patch.object(policy, "measure_zstd_tar_bytes", return_value=measured_zstd),
                    contextlib.redirect_stderr(io.StringIO()),
                ):
                    dec = policy.prune_and_decide(
                        preset=preset,
                        ccache_dir=ccache_dir,
                        ref="refs/heads/main",
                        allow_json=json.dumps({preset: grant}),
                        matched_key=f"ccache-{preset}-old",
                        build_start_epoch=1000,
                        now_epoch=1200,
                        ccache_bin=str(fake_bin),
                    )
                self.assertEqual((dec.should_save, dec.reason), (exp_save, exp_reason), label)

        # 5. Tier 1b cold-restore (unsaved preset) threshold is UNCHANGED (still 75% * hard_cap):
        # an unsaved linux-gcc-control (75% * 2.1 GB = 1.575 GB) is NOT admitted at 830 MB remaining.
        caches_cold_ctrl = [dict(c) for c in main_21 if not str(c["key"]).startswith("ccache-linux-gcc-control-")]
        pad_cold = (10_000_000_000 - policy.DEFAULT_SAFETY_MARGIN_BYTES - 830_000_000) - sum(
            int(c["size_in_bytes"]) for c in caches_cold_ctrl
        )
        caches_cold_ctrl[0]["size_in_bytes"] = int(caches_cold_ctrl[0]["size_in_bytes"]) + pad_cold
        total_cold = sum(int(c["size_in_bytes"]) for c in caches_cold_ctrl)
        ccache_first_run = next(r for r in range(50) if not policy._msys2_before_unsaved_ccache(r))
        p_cold = policy.compute_budget_plan(
            caches=caches_cold_ctrl,
            usage_bytes=total_cold,
            usage_count=len(caches_cold_ctrl),
            now_epoch=NOW_EPOCH,
            cpp_hash="coldunchanged001",
            run_number=ccache_first_run,
        )
        self.assertEqual(p_cold.remaining_budget_bytes, 830_000_000)
        self.assertNotIn("linux-gcc-control", p_cold.allow_map)

    def test_pruned_min_req_exact_one_byte_boundaries(self) -> None:
        self.assertEqual(tuple(policy.EXISTING_PRUNED_MIN_REQ_BYTES.keys()), policy.PRESET_ORDER)
        self.assertEqual(
            policy.EXISTING_PRUNED_MIN_REQ_BYTES,
            {
                "windows-mingw-release": 100_000_000,
                "windows-mingw-control": 100_000_000,
                "linux-gcc-control": 350_000_000,
                "linux-clang-asan": 200_000_000,
                "linux-clang-tsan": 150_000_000,
                "linux-gcc-debug": 200_000_000,
                "linux-gcc-release": 100_000_000,
                "linux-gcc-static": 100_000_000,
                "linux-oldest-cmake": 100_000_000,
            },
        )
        main_21, base_total = self._live_main_21_caches_8190mb()

        def _caches_with_remaining(
            rem_bytes: int,
            *,
            exact_hit_presets: set[str] | None = None,
            cpp_hash: str = "boundhash0000001",
        ) -> tuple[list[dict[str, object]], int]:
            target_used = policy.DEFAULT_BUDGET_BYTES - policy.DEFAULT_SAFETY_MARGIN_BYTES - rem_bytes
            pad = target_used - base_total
            self.assertGreater(pad, 0)
            caches = []
            for entry in main_21:
                cloned = dict(entry)
                key = str(cloned["key"])
                for preset in exact_hit_presets or ():
                    if key.startswith(f"ccache-{preset}-"):
                        cloned["key"] = f"ccache-{preset}-comp1234-{cpp_hash}"
                caches.append(cloned)
            caches.append(_cache_entry(6100, "pr-boundary-pad", pad, ref="refs/pull/991/merge", age_days=1.0))
            total = sum(int(c["size_in_bytes"]) for c in caches)
            self.assertEqual(total, target_used)
            return caches, total

        # 1. 100 MB Windows tier (all presets Tier 2): 99,999,999 B denied vs 100,000,000 B admitted.
        caches_win_below, total_win_below = _caches_with_remaining(99_999_999)
        for run_num in range(1, 21):
            p = policy.compute_budget_plan(
                caches=caches_win_below,
                usage_bytes=total_win_below,
                usage_count=len(caches_win_below),
                now_epoch=NOW_EPOCH,
                cpp_hash="boundwin00000001",
                run_number=run_num,
            )
            self.assertEqual(p.remaining_budget_bytes, 99_999_999)
            self.assertEqual((p.allow_map, p.msys2_allow_map, p.reason), ({}, {}, "budget-too-small"))

        caches_win_exact, total_win_exact = _caches_with_remaining(100_000_000)
        seen_win: set[str] = set()
        for run_num in range(1, 21):
            p = policy.compute_budget_plan(
                caches=caches_win_exact,
                usage_bytes=total_win_exact,
                usage_count=len(caches_win_exact),
                now_epoch=NOW_EPOCH,
                cpp_hash="boundwin00000002",
                run_number=run_num,
            )
            self.assertEqual(p.remaining_budget_bytes, 100_000_000)
            self.assertEqual(p.reason, "ok")
            self.assertEqual(p.msys2_allow_map, {})
            self.assertEqual(len(p.allow_map), 1)
            preset, grant = next(iter(p.allow_map.items()))
            self.assertIn(preset, ("windows-mingw-release", "windows-mingw-control"))
            self.assertEqual(grant, 100_000_000)
            self.assertEqual(
                p.current_used_bytes + grant + p.dynamic_reserve_bytes + policy.DEFAULT_SAFETY_MARGIN_BYTES,
                policy.DEFAULT_BUDGET_BYTES,
            )
            seen_win.add(preset)
        self.assertEqual(seen_win, {"windows-mingw-release", "windows-mingw-control"})

        # 2. All 4 floor tiers (100M, 150M, 200M, 350M) with Windows exact-hit (t2_win empty so
        # Linux admission is tested strictly at each preset's exact ±1 B boundary):
        win_pair = {"windows-mingw-release", "windows-mingw-control"}
        tier_cases = [
            (
                100_000_000,
                {"linux-gcc-release", "linux-gcc-static", "linux-oldest-cmake"},
                {"linux-clang-tsan", "linux-clang-asan", "linux-gcc-debug", "linux-gcc-control"},
            ),
            (
                150_000_000,
                {"linux-clang-tsan"},
                {"linux-clang-asan", "linux-gcc-debug", "linux-gcc-control"},
            ),
            (
                200_000_000,
                {"linux-clang-asan", "linux-gcc-debug"},
                {"linux-gcc-control"},
            ),
            (
                350_000_000,
                {"linux-gcc-control"},
                set(),
            ),
        ]
        exact_hash = "boundwinexact001"
        for floor_bytes, tier_presets, higher_presets in tier_cases:
            with self.subTest(floor_bytes=floor_bytes):
                # floor_bytes - 1: none of tier_presets or higher_presets may be admitted.
                caches_below, total_below = _caches_with_remaining(
                    floor_bytes - 1, exact_hit_presets=win_pair, cpp_hash=exact_hash
                )
                for run_num in range(1, 61):
                    p = policy.compute_budget_plan(
                        caches=caches_below,
                        usage_bytes=total_below,
                        usage_count=len(caches_below),
                        now_epoch=NOW_EPOCH,
                        cpp_hash=exact_hash,
                        run_number=run_num,
                    )
                    self.assertEqual(p.remaining_budget_bytes, floor_bytes - 1)
                    self.assertEqual(p.msys2_allow_map, {})
                    if floor_bytes == 100_000_000:
                        self.assertEqual((p.allow_map, p.reason), ({}, "budget-too-small"))
                    else:
                        self.assertEqual(p.reason, "ok")
                        self.assertFalse(
                            set(p.allow_map.keys()) & (tier_presets | higher_presets),
                            f"admitted above-floor preset at {floor_bytes - 1} B: {p.allow_map}",
                        )

                # floor_bytes: every preset in tier_presets IS admitted; higher_presets still denied.
                caches_exact, total_exact = _caches_with_remaining(
                    floor_bytes, exact_hit_presets=win_pair, cpp_hash=exact_hash
                )
                seen_tier: set[str] = set()
                for run_num in range(1, 81):
                    p = policy.compute_budget_plan(
                        caches=caches_exact,
                        usage_bytes=total_exact,
                        usage_count=len(caches_exact),
                        now_epoch=NOW_EPOCH,
                        cpp_hash=exact_hash,
                        run_number=run_num,
                    )
                    self.assertEqual(p.remaining_budget_bytes, floor_bytes)
                    self.assertEqual(p.msys2_allow_map, {})
                    self.assertEqual(p.reason, "ok")
                    self.assertFalse(
                        set(p.allow_map.keys()) & higher_presets,
                        f"admitted higher-tier preset at {floor_bytes} B: {p.allow_map}",
                    )
                    self.assertLessEqual(
                        p.current_used_bytes
                        + sum(p.allow_map.values())
                        + p.dynamic_reserve_bytes
                        + policy.DEFAULT_SAFETY_MARGIN_BYTES,
                        policy.DEFAULT_BUDGET_BYTES,
                    )
                    for preset in tier_presets:
                        if preset in p.allow_map:
                            self.assertGreaterEqual(p.allow_map[preset], floor_bytes)
                            seen_tier.add(preset)
                self.assertEqual(seen_tier, tier_presets, f"tier {floor_bytes} missing {tier_presets - seen_tier}")

        # 3. Exact 350,000,000 B with ALL 9 presets in Tier 2: left >= 350M uses unweighted pool
        # and admits all 9 presets including linux-gcc-control.
        caches_350_all, total_350_all = _caches_with_remaining(350_000_000)
        seen_all_350: set[str] = set()
        for run_num in range(1, 61):
            p = policy.compute_budget_plan(
                caches=caches_350_all,
                usage_bytes=total_350_all,
                usage_count=len(caches_350_all),
                now_epoch=NOW_EPOCH,
                cpp_hash="bound350all00001",
                run_number=run_num,
            )
            self.assertEqual(p.remaining_budget_bytes, 350_000_000)
            self.assertEqual(len(p.allow_map), 1)
            preset, grant = next(iter(p.allow_map.items()))
            self.assertEqual(grant, 350_000_000)
            self.assertEqual(preset, policy.PRESET_ORDER[policy._weyl_leader_index(run_num, 9)])
            seen_all_350.add(preset)
        self.assertEqual(seen_all_350, set(policy.PRESET_ORDER))

    def test_b1_plus_scenarios_s0_s1_s2_s2b_s3_and_180_window_guarantees(self) -> None:
        main_21, total_8190 = self._live_main_21_caches_8190mb()
        strides = (1, 2, 4, 7, 9, 18)

        def _assert_10gb(plan: policy.BudgetPlan) -> None:
            self.assertLessEqual(
                plan.current_used_bytes
                + sum(plan.allow_map.values())
                + sum(plan.msys2_allow_map.values())
                + plan.dynamic_reserve_bytes
                + plan.weekly_seed_reserve_bytes
                + policy.DEFAULT_SAFETY_MARGIN_BYTES,
                policy.DEFAULT_BUDGET_BYTES,
            )

        def _build_pr_padded(
            base_rows: list[dict[str, object]],
            target_total: int,
            pr_count: int,
            *,
            start_id: int = 4100,
        ) -> tuple[list[dict[str, object]], int]:
            rows = [dict(c) for c in base_rows]
            diff = target_total - sum(int(c["size_in_bytes"]) for c in rows)
            self.assertGreater(diff, 0)
            base_sz, rem_sz = divmod(diff, pr_count)
            for idx in range(pr_count):
                rows.append(
                    _cache_entry(
                        start_id + idx,
                        f"pr-live-{idx}",
                        base_sz + (rem_sz if idx == 0 else 0),
                        ref=f"refs/pull/{920 + idx}/merge",
                        age_days=1.5,
                    )
                )
            total = sum(int(c["size_in_bytes"]) for c in rows)
            self.assertEqual(total, target_total)
            return rows, total

        def _check_winrel_180_within_3(
            rows: list[dict[str, object]],
            total: int,
            cpp_hash: str,
            min_grant: int,
            label: str,
        ) -> None:
            hits = 0
            worst_runs = 0
            for stride in strides:
                for start in range(1, 31):
                    first_hit = None
                    for step in range(3):
                        p = policy.compute_budget_plan(
                            caches=rows,
                            usage_bytes=total,
                            usage_count=len(rows),
                            now_epoch=NOW_EPOCH,
                            cpp_hash=cpp_hash,
                            run_number=start + step * stride,
                        )
                        self.assertEqual(p.reason, "ok", label)
                        _assert_10gb(p)
                        if p.allow_map.get("windows-mingw-release", 0) >= min_grant:
                            first_hit = step + 1
                            break
                    if first_hit is not None:
                        hits += 1
                        worst_runs = max(worst_runs, first_hit)
            self.assertEqual(hits, 180, f"{label}: Windows Release hit {hits}/180 within 3 runs")
            self.assertLessEqual(worst_runs, 3, f"{label}: worst runs {worst_runs} > 3")

        # S0 (#2855, 9,136,935,974 B, left = 273,064,026 B, all presets Tier 2):
        # Windows Release admitted 180/180 within <= 3 runs.
        caches_s0, total_s0 = _build_pr_padded(main_21, 9_136_935_974, 12, start_id=4100)
        _check_winrel_180_within_3(caches_s0, total_s0, "s0hash0000000001", 53_704_151, "S0-9.137G")

        # S1 (#2856, 9,199,534,802 B, 34 entries, Control exact-hit Tier 3, left = 210,465,198 B):
        # Windows Release admitted 180/180 within <= 3 runs (every run!), with 50% paired second slot.
        s1_hash = "s1ctrl0000000001"
        s1_base = [dict(c) for c in main_21]
        for entry in s1_base:
            if str(entry["key"]).startswith("ccache-windows-mingw-control-"):
                entry["key"] = f"ccache-windows-mingw-control-comp1234-{s1_hash}"
        caches_s1, total_s1 = _build_pr_padded(s1_base, 9_199_534_802, 13, start_id=4200)
        self.assertEqual(len(caches_s1), 34)
        _check_winrel_180_within_3(caches_s1, total_s1, s1_hash, 110_465_198, "S1-9.200G")
        seen_s1_second: set[str] = set()
        seen_s1_full = False
        for run_num in range(1, 41):
            p = policy.compute_budget_plan(
                caches=caches_s1,
                usage_bytes=total_s1,
                usage_count=len(caches_s1),
                now_epoch=NOW_EPOCH,
                cpp_hash=s1_hash,
                run_number=run_num,
            )
            self.assertEqual(p.remaining_budget_bytes, 600_465_198)
            self.assertEqual(p.msys2_allow_map, {"msys2-release": 390_000_000})
            self.assertIn("windows-mingw-release", p.allow_map)
            self.assertEqual(sum(p.allow_map.values()), 210_465_198)
            _assert_10gb(p)
            if len(p.allow_map) == 1:
                self.assertEqual(p.allow_map["windows-mingw-release"], 210_465_198)
                seen_s1_full = True
            else:
                self.assertEqual(p.allow_map["windows-mingw-release"], 110_465_198)
                others = {k: v for k, v in p.allow_map.items() if k != "windows-mingw-release"}
                self.assertEqual(len(others), 1)
                sec_preset, sec_grant = next(iter(others.items()))
                self.assertEqual(sec_grant, 100_000_000)
                seen_s1_second.add(sec_preset)
        self.assertTrue(seen_s1_full)
        self.assertEqual(
            seen_s1_second,
            {"linux-gcc-release", "linux-gcc-static", "linux-oldest-cmake", "windows-mingw-control"},
        )

        # S2 (post-Release 9,253,238,953 B, 35 entries, both Windows exact-hit Tier 3,
        # windows-mingw-release pruned 53,704,151 B, left = 156,761,047 B ~ 156.8 MB):
        # All 4 fitting Linux presets (tsan, release, static, oldest) rotate with 0 starvation
        # and save cleanly via prune-and-decide within 10 GB.
        caches_s2 = [dict(c) for c in caches_s1] + [
            _cache_entry(4300, f"ccache-windows-mingw-release-comp1234-{s1_hash}", 53_704_151, age_days=0.01)
        ]
        total_s2 = sum(int(c["size_in_bytes"]) for c in caches_s2)
        self.assertEqual(len(caches_s2), 35)
        self.assertEqual(total_s2, 9_253_238_953)
        expected_s2_linux = {"linux-clang-tsan", "linux-gcc-release", "linux-gcc-static", "linux-oldest-cmake"}
        forbidden_s2 = {"linux-clang-asan", "linux-gcc-debug", "linux-gcc-control"}
        s2_grants: dict[str, int] = {}
        seen_s2_t3_reserve = False
        for stride in strides:
            seen_s2: set[str] = set()
            for step in range(40):
                p = policy.compute_budget_plan(
                    caches=caches_s2,
                    usage_bytes=total_s2,
                    usage_count=len(caches_s2),
                    now_epoch=NOW_EPOCH,
                    cpp_hash=s1_hash,
                    run_number=1 + step * stride,
                )
                self.assertEqual(p.reason, "ok")
                self.assertEqual(p.remaining_budget_bytes, 546_761_047)
                self.assertEqual(p.msys2_allow_map, {"msys2-release": 390_000_000})
                self.assertEqual(sum(p.allow_map.values()), 156_761_047)
                self.assertFalse(set(p.allow_map.keys()) & forbidden_s2, f"unexpected grant: {p.allow_map}")
                _assert_10gb(p)
                seen_s2.update(p.allow_map.keys())
                for k, v in p.allow_map.items():
                    s2_grants[k] = max(s2_grants.get(k, 0), v)
                if p.allow_map.get("windows-mingw-release") == 56_761_047:
                    self.assertEqual(p.allow_map.get("linux-gcc-release"), 100_000_000)
                    seen_s2_t3_reserve = True
            self.assertTrue(expected_s2_linux.issubset(seen_s2), f"S2 stride={stride} missing {expected_s2_linux - seen_s2}")
        self.assertTrue(seen_s2_t3_reserve, "Tier 3 pruned WinRel leader must leave 100 MB for Linux Tier 2")

        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            ccache_dir = tmp / ".ccache"
            ccache_dir.mkdir()
            fake_bin = _write_fake_ccache(
                tmp,
                "import sys\n"
                "if sys.argv[1:] == ['--print-stats']:\n"
                "    print('direct_cache_hit\\t500\\npreprocessed_cache_hit\\t0\\ncache_miss\\t80')\n",
            )
            for preset, pruned_size in (
                ("linux-clang-tsan", 128_600_000),
                ("linux-gcc-release", 84_000_000),
                ("linux-gcc-static", 51_600_000),
                ("linux-oldest-cmake", 51_500_000),
            ):
                with (
                    self.subTest(s2_save=preset),
                    mock.patch.object(policy, "dir_size_bytes", return_value=pruned_size * 2),
                    mock.patch.object(policy, "measure_zstd_tar_bytes", return_value=pruned_size),
                ):
                    dec = policy.prune_and_decide(
                        preset=preset,
                        ccache_dir=ccache_dir,
                        ref="refs/heads/main",
                        allow_json=json.dumps({preset: s2_grants[preset]}),
                        matched_key=f"ccache-{preset}-old",
                        build_start_epoch=1000,
                        now_epoch=1200,
                        ccache_bin=str(fake_bin),
                    )
                self.assertEqual((dec.should_save, dec.reason), (True, "miss-threshold"), preset)
                self.assertLessEqual(
                    total_s2 + pruned_size + 390_000_000 + policy.DEFAULT_SAFETY_MARGIN_BYTES,
                    policy.DEFAULT_BUDGET_BYTES,
                )

        # S2b (9,253,238,953 B on new C++ hash -> both Windows back in Tier 2, left = 156,761,047 B):
        # Windows Release admitted 180/180 within <= 3 runs (both with legacy Control and pruned Control).
        _check_winrel_180_within_3(caches_s2, total_s2, "s2bnewcpp0000001", 53_704_151, "S2b-9.253G-legacy-ctrl")

        # S3 (8,190,256,915 B steady state, left = 829,743,085 B >= 350 MB):
        # Unweighted Weyl leader selection across all 9 presets with zero regression vs prior steady state.
        for stride in strides:
            last_seen = {p: -1 for p in policy.PRESET_ORDER}
            max_gap = {p: 0 for p in policy.PRESET_ORDER}
            for step in range(120):
                run_num = 1 + step * stride
                p = policy.compute_budget_plan(
                    caches=main_21,
                    usage_bytes=total_8190,
                    usage_count=len(main_21),
                    now_epoch=NOW_EPOCH,
                    cpp_hash="s3steady00000001",
                    run_number=run_num,
                )
                self.assertEqual(p.reason, "ok")
                self.assertEqual(p.remaining_budget_bytes, 1_609_743_085)
                expected_leader = policy.PRESET_ORDER[policy._weyl_leader_index(run_num, len(policy.PRESET_ORDER))]
                self.assertIn(expected_leader, p.allow_map)
                _assert_10gb(p)
                for preset in p.allow_map:
                    if last_seen[preset] != -1:
                        max_gap[preset] = max(max_gap[preset], step - last_seen[preset])
                    last_seen[preset] = step
            for preset in policy.PRESET_ORDER:
                self.assertGreaterEqual(last_seen[preset], 0, f"S3 stride={stride} starved {preset}")
                self.assertLessEqual(max_gap[preset], 25, f"S3 stride={stride} {preset} gap {max_gap[preset]} > 25")

    def test_tight_budget_defenses_cases_1_2_3_and_tier3_reserve(self) -> None:
        main_21, base_total = self._live_main_21_caches_8190mb()
        strides = (1, 2, 4, 7, 9, 18)

        def _make_state(
            *,
            left_bytes: int,
            ages_days: dict[str, float] | None = None,
            exact_hit_presets: set[str] | None = None,
            cpp_hash: str = "defhash000000001",
        ) -> tuple[list[dict[str, object]], int]:
            # Leave 1 synced MSYS2 slot (390 MB) + left_bytes after 200 MB safety margin.
            rem_total = 390_000_000 + left_bytes
            target_used = policy.DEFAULT_BUDGET_BYTES - policy.DEFAULT_SAFETY_MARGIN_BYTES - rem_total
            pad = target_used - base_total
            self.assertGreater(pad, 0)
            rows: list[dict[str, object]] = []
            for entry in main_21:
                cloned = dict(entry)
                key = str(cloned["key"])
                for preset in policy.PRESET_ORDER:
                    if key.startswith(f"ccache-{preset}-"):
                        if ages_days and preset in ages_days:
                            cloned["created_at"] = _iso_days_ago(ages_days[preset])
                        if exact_hit_presets and preset in exact_hit_presets:
                            cloned["key"] = f"ccache-{preset}-comp1234-{cpp_hash}"
                rows.append(cloned)
            rows.append(_cache_entry(6500, "pr-def-pad", pad, ref="refs/pull/995/merge", age_days=1.0))
            total = sum(int(c["size_in_bytes"]) for c in rows)
            self.assertEqual(total, target_used)
            return rows, total

        # Case 1 (left = 150M and 250M): both Windows presets stuck below-threshold in Tier 2.
        # While fitting non-Windows presets are < 5d old (even if non-fitting linux-gcc-control is 6d old),
        # Windows protection holds; once any fitting non-Windows preset reaches 5d, full Weyl pool opens
        # across all 6 strides with zero permanent starvation!
        for left_mb, expected_linux in (
            (150_000_000, {"linux-clang-tsan", "linux-gcc-release", "linux-gcc-static", "linux-oldest-cmake"}),
            (
                250_000_000,
                {
                    "linux-clang-asan",
                    "linux-clang-tsan",
                    "linux-gcc-debug",
                    "linux-gcc-release",
                    "linux-gcc-static",
                    "linux-oldest-cmake",
                },
            ),
        ):
            with self.subTest(case1_left=left_mb):
                # Non-fitting linux-gcc-control aged 6d must NOT unlock while fitting Linux presets are 4.9d.
                rows_young, total_young = _make_state(
                    left_bytes=left_mb,
                    ages_days={"linux-gcc-control": 6.0, "linux-gcc-release": 4.9},
                )
                for run_num in range(1, 25):
                    p = policy.compute_budget_plan(
                        caches=rows_young,
                        usage_bytes=total_young,
                        usage_count=len(rows_young),
                        now_epoch=NOW_EPOCH,
                        cpp_hash="case1young000001",
                        run_number=run_num,
                    )
                    self.assertTrue(
                        set(p.allow_map.keys()).issubset({"windows-mingw-release", "windows-mingw-control"}),
                        f"unexpected unlock before fitting Linux reached 5d: {p.allow_map}",
                    )
                    self.assertEqual(sum(p.allow_map.values()), left_mb)

                # Once a fitting Linux preset reaches 5.0d -> full unweighted Weyl pool opens!
                rows_aged, total_aged = _make_state(
                    left_bytes=left_mb,
                    ages_days={"linux-gcc-release": policy.DEFAULT_REFRESH_AGE_DAYS},
                )
                for stride in strides:
                    seen: set[str] = set()
                    for step in range(80):
                        p = policy.compute_budget_plan(
                            caches=rows_aged,
                            usage_bytes=total_aged,
                            usage_count=len(rows_aged),
                            now_epoch=NOW_EPOCH,
                            cpp_hash="case1aged0000001",
                            run_number=1 + step * stride,
                        )
                        self.assertEqual(sum(p.allow_map.values()), left_mb)
                        self.assertNotIn("linux-gcc-control", p.allow_map)
                        seen.update(p.allow_map.keys())
                    self.assertTrue(
                        expected_linux.issubset(seen),
                        f"Case 1 left={left_mb} stride={stride} starved {expected_linux - seen}",
                    )

        # Case 2 (left = 150M, both Windows legacy min_req=100M -> only 1 slot fits):
        # Both Windows presets alternate via WEYL_LN2 across all 6 strides with bounded gap <= 5.
        rows_c2, total_c2 = _make_state(left_bytes=150_000_000)
        for stride in strides:
            last_seen = {"windows-mingw-release": -1, "windows-mingw-control": -1}
            max_gap = {"windows-mingw-release": 0, "windows-mingw-control": 0}
            for step in range(40):
                p = policy.compute_budget_plan(
                    caches=rows_c2,
                    usage_bytes=total_c2,
                    usage_count=len(rows_c2),
                    now_epoch=NOW_EPOCH,
                    cpp_hash="case2hash0000001",
                    run_number=1 + step * stride,
                )
                self.assertEqual(len(p.allow_map), 1)
                preset, grant = next(iter(p.allow_map.items()))
                self.assertIn(preset, last_seen)
                self.assertEqual(grant, 150_000_000)
                if last_seen[preset] != -1:
                    max_gap[preset] = max(max_gap[preset], step - last_seen[preset])
                last_seen[preset] = step
            for preset in last_seen:
                self.assertGreaterEqual(last_seen[preset], 0, f"Case 2 stride={stride} starved {preset}")
                self.assertLessEqual(max_gap[preset], 5, f"Case 2 stride={stride} {preset} gap {max_gap[preset]} > 5")

        # Case 3 (left = 220M, WinRel measured pruned size 150M > 220M - 100M = 120M):
        # With Control exact-hit Tier 3, paired runs give WinRel 120M (rejected by prune-and-decide),
        # while independent WEYL_PHI unpaired runs give full 220M >= 150M within <= 3 runs on normal
        # strides (1/2/4/7/9) and bounded across all 6 strides (and even with both Windows in t2_win).
        c3_hash = "case3ctrl0000001"
        rows_c3, total_c3 = _make_state(left_bytes=220_000_000, exact_hit_presets={"windows-mingw-control"}, cpp_hash=c3_hash)
        paired_winrel_grant: int | None = None
        full_winrel_grant: int | None = None
        for stride in strides:
            max_wait = 3 if stride in (1, 2, 4, 7, 9) else 5
            for start in range(1, 31):
                hit_step = None
                for step in range(max_wait):
                    p = policy.compute_budget_plan(
                        caches=rows_c3,
                        usage_bytes=total_c3,
                        usage_count=len(rows_c3),
                        now_epoch=NOW_EPOCH,
                        cpp_hash=c3_hash,
                        run_number=start + step * stride,
                    )
                    self.assertEqual(sum(p.allow_map.values()), 220_000_000)
                    grant = p.allow_map["windows-mingw-release"]
                    if grant == 120_000_000:
                        paired_winrel_grant = grant
                    if grant == 220_000_000:
                        full_winrel_grant = grant
                        hit_step = step + 1
                        break
                self.assertIsNotNone(hit_step, f"Case 3 stride={stride} start={start} missed full 220M grant")
        self.assertEqual((paired_winrel_grant, full_winrel_grant), (120_000_000, 220_000_000))

        # Prove prune-and-decide rejects 150M under 120M paired grant and saves cleanly under 220M full grant.
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            ccache_dir = tmp / ".ccache"
            ccache_dir.mkdir()
            fake_bin = _write_fake_ccache(
                tmp,
                "import sys\n"
                "if sys.argv[1:] == ['--print-stats']:\n"
                "    print('direct_cache_hit\\t500\\npreprocessed_cache_hit\\t0\\ncache_miss\\t80')\n",
            )
            with (
                mock.patch.object(policy, "dir_size_bytes", return_value=300_000_000),
                mock.patch.object(policy, "measure_zstd_tar_bytes", return_value=150_000_000),
                contextlib.redirect_stderr(io.StringIO()),
            ):
                dec_rej = policy.prune_and_decide(
                    preset="windows-mingw-release",
                    ccache_dir=ccache_dir,
                    ref="refs/heads/main",
                    allow_json=json.dumps({"windows-mingw-release": paired_winrel_grant}),
                    matched_key="ccache-windows-mingw-release-old",
                    build_start_epoch=1000,
                    now_epoch=1200,
                    ccache_bin=str(fake_bin),
                )
                dec_ok = policy.prune_and_decide(
                    preset="windows-mingw-release",
                    ccache_dir=ccache_dir,
                    ref="refs/heads/main",
                    allow_json=json.dumps({"windows-mingw-release": full_winrel_grant}),
                    matched_key="ccache-windows-mingw-release-old",
                    build_start_epoch=1000,
                    now_epoch=1200,
                    ccache_bin=str(fake_bin),
                )
            self.assertEqual((dec_rej.should_save, dec_rej.reason), (False, "size-cap-exceeded"))
            self.assertEqual((dec_ok.should_save, dec_ok.reason), (True, "miss-threshold"))

        # Both Windows in t2_win at left = 220M: independent WEYL_PHI still delivers full 220M to WinRel
        # across all 6 strides (proving no lockstep aliasing between WEYL_LN2 and WEYL_PHI).
        rows_c3_both, total_c3_both = _make_state(left_bytes=220_000_000)
        for stride in strides:
            seen_full_both = False
            for step in range(10):
                p = policy.compute_budget_plan(
                    caches=rows_c3_both,
                    usage_bytes=total_c3_both,
                    usage_count=len(rows_c3_both),
                    now_epoch=NOW_EPOCH,
                    cpp_hash="case3both0000001",
                    run_number=1 + step * stride,
                )
                if p.allow_map.get("windows-mingw-release") == 220_000_000:
                    seen_full_both = True
                    break
            self.assertTrue(seen_full_both, f"Case 3 (both win) stride={stride} never gave full 220M grant")

        # Tier 3 leader leaves room for Tier 2 on 50% WEYL_PHI runs and grants full `left` on the
        # other 50% (normal branch), preserving both Tier 2 progress and Tier 3 compiler recovery:
        # (a) left = 210,465,198 B, both Windows exact-hit Tier 3, 6 Linux presets Tier 2 (pool len = 8):
        #     Control is at pool index 7 -> reserved run gives 110,465,198 + linux-gcc-release 100,000,000;
        #     non-reserved run gives full 210,465,198 B to Control.
        t3_hash = "tier3res00000001"
        rows_t3_210, total_t3_210 = _make_state(
            left_bytes=210_465_198,
            exact_hit_presets={"windows-mingw-release", "windows-mingw-control"},
            cpp_hash=t3_hash,
        )
        ctrl_reserve_run = next(
            r for r in range(1, 200)
            if policy._weyl_leader_index(r, 8) == 7 and policy._weyl_index(r, 2, policy.WEYL_PHI) == 0
        )
        ctrl_full_run = next(
            r for r in range(1, 200)
            if policy._weyl_leader_index(r, 8) == 7 and policy._weyl_index(r, 2, policy.WEYL_PHI) == 1
        )
        p_t3_210_res = policy.compute_budget_plan(
            caches=rows_t3_210,
            usage_bytes=total_t3_210,
            usage_count=len(rows_t3_210),
            now_epoch=NOW_EPOCH,
            cpp_hash=t3_hash,
            run_number=ctrl_reserve_run,
        )
        self.assertEqual(
            p_t3_210_res.allow_map,
            {"windows-mingw-control": 110_465_198, "linux-gcc-release": 100_000_000},
        )
        p_t3_210_full = policy.compute_budget_plan(
            caches=rows_t3_210,
            usage_bytes=total_t3_210,
            usage_count=len(rows_t3_210),
            now_epoch=NOW_EPOCH,
            cpp_hash=t3_hash,
            run_number=ctrl_full_run,
        )
        self.assertEqual(p_t3_210_full.allow_map, {"windows-mingw-control": 210_465_198})

        # (b) left = 210,465,198 B with aged_non_win=True (normal branch), Control Tier 3, WinRel Tier 2:
        #     Control leads (pool index 7) -> reserved run gives 110,465,198 + WinRel 100,000,000;
        #     non-reserved run gives full 210,465,198 B to Control!
        rows_t3_aged, total_t3_aged = _make_state(
            left_bytes=210_465_198,
            ages_days={"linux-gcc-release": policy.DEFAULT_REFRESH_AGE_DAYS},
            exact_hit_presets={"windows-mingw-control"},
            cpp_hash=t3_hash,
        )
        p_t3_aged_res = policy.compute_budget_plan(
            caches=rows_t3_aged,
            usage_bytes=total_t3_aged,
            usage_count=len(rows_t3_aged),
            now_epoch=NOW_EPOCH,
            cpp_hash=t3_hash,
            run_number=ctrl_reserve_run,
        )
        self.assertEqual(
            p_t3_aged_res.allow_map,
            {"windows-mingw-control": 110_465_198, "windows-mingw-release": 100_000_000},
        )
        p_t3_aged_full = policy.compute_budget_plan(
            caches=rows_t3_aged,
            usage_bytes=total_t3_aged,
            usage_count=len(rows_t3_aged),
            now_epoch=NOW_EPOCH,
            cpp_hash=t3_hash,
            run_number=ctrl_full_run,
        )
        self.assertEqual(p_t3_aged_full.allow_map, {"windows-mingw-control": 210_465_198})

        # (c) left = 150,000,000 B < 100M + 100M (t2_win empty -> normal branch, pool len = 6):
        #     Tier 3 Control leader (pool index 5) STILL gets full 150,000,000 B even on WEYL_PHI==0!
        rows_t3_150, total_t3_150 = _make_state(
            left_bytes=150_000_000,
            exact_hit_presets={"windows-mingw-release", "windows-mingw-control"},
            cpp_hash=t3_hash,
        )
        ctrl_150_run = next(
            r for r in range(1, 200)
            if policy._weyl_leader_index(r, 6) == 5 and policy._weyl_index(r, 2, policy.WEYL_PHI) == 0
        )
        p_t3_150 = policy.compute_budget_plan(
            caches=rows_t3_150,
            usage_bytes=total_t3_150,
            usage_count=len(rows_t3_150),
            now_epoch=NOW_EPOCH,
            cpp_hash=t3_hash,
            run_number=ctrl_150_run,
        )
        self.assertEqual(p_t3_150.allow_map, {"windows-mingw-control": 150_000_000})

        # Challenger B1 regressions (150 MB & 250 MB): both Windows presets stuck in Tier 2 while a
        # fitting 6-day-old cpp_hash-matching Tier 3 `linux-gcc-release` needs a compiler update ->
        # `aged_non_win` inspects full `pool` (t2_fit + t3_fit) so `linux-gcc-release` receives
        # >= 100 MB multiple times in 102 runs across all 6 strides (while non-fitting 6d Tier 3
        # `linux-gcc-control` still does NOT prematurely unlock Windows protection).
        b1_hash = "chalb1t300000001"
        for left_mb in (150_000_000, 250_000_000):
            with self.subTest(challenger_b1_left=left_mb):
                rows_nonfit, total_nonfit = _make_state(
                    left_bytes=left_mb,
                    ages_days={"linux-gcc-control": 6.0},
                    exact_hit_presets={"linux-gcc-control"},
                    cpp_hash=b1_hash,
                )
                for run_num in range(1, 25):
                    p = policy.compute_budget_plan(
                        caches=rows_nonfit,
                        usage_bytes=total_nonfit,
                        usage_count=len(rows_nonfit),
                        now_epoch=NOW_EPOCH,
                        cpp_hash=b1_hash,
                        run_number=run_num,
                    )
                    self.assertTrue(
                        set(p.allow_map.keys()).issubset({"windows-mingw-release", "windows-mingw-control"}),
                        f"non-fitting aged Tier 3 linux-gcc-control unlocked at {left_mb}: {p.allow_map}",
                    )

                rows_b1, total_b1 = _make_state(
                    left_bytes=left_mb,
                    ages_days={"linux-gcc-release": 6.0},
                    exact_hit_presets={"linux-gcc-release"},
                    cpp_hash=b1_hash,
                )
                for stride in strides:
                    grants_ok = 0
                    for step in range(102):
                        p = policy.compute_budget_plan(
                            caches=rows_b1,
                            usage_bytes=total_b1,
                            usage_count=len(rows_b1),
                            now_epoch=NOW_EPOCH,
                            cpp_hash=b1_hash,
                            run_number=1 + step * stride,
                        )
                        self.assertEqual(p.reason, "ok")
                        self.assertLessEqual(
                            p.current_used_bytes
                            + sum(p.allow_map.values())
                            + sum(p.msys2_allow_map.values())
                            + p.dynamic_reserve_bytes
                            + policy.DEFAULT_SAFETY_MARGIN_BYTES,
                            policy.DEFAULT_BUDGET_BYTES,
                        )
                        if p.allow_map.get("linux-gcc-release", 0) >= 100_000_000:
                            grants_ok += 1
                    self.assertGreaterEqual(
                        grants_ok,
                        4,
                        f"B1 left={left_mb} stride={stride}: 6d Tier 3 linux-gcc-release got {grants_ok}/102 grants",
                    )

        # Challenger B2 regression (227 MB): Tier 3 `windows-mingw-release` (old 53.69 MB, compiler
        # update measured 55 MB) vs Tier 2 `linux-gcc-debug` (172.87 MB, min_t2 = 172.87 MB).
        # 227 - 172.87 = 54.13 MB < 55 MB on WEYL_PHI==0 reserved runs, while WEYL_PHI==1 runs
        # grant full 227 MB >= 55 MB multiple times per 102 runs across all 6 strides!
        b2_hash = "chalb2t300000001"
        b2_t3_presets = set(policy.PRESET_ORDER) - {"linux-gcc-debug"}
        b2_rows_base = [dict(c) for c in main_21]
        for entry in b2_rows_base:
            key = str(entry["key"])
            if key.startswith("ccache-windows-mingw-release-"):
                entry["size_in_bytes"] = 53_690_000
                entry["key"] = f"ccache-windows-mingw-release-comp1234-{b2_hash}"
            elif key.startswith("ccache-linux-gcc-debug-"):
                entry["size_in_bytes"] = 172_870_000
            else:
                for preset in b2_t3_presets:
                    if key.startswith(f"ccache-{preset}-"):
                        entry["key"] = f"ccache-{preset}-comp1234-{b2_hash}"
        target_b2 = policy.DEFAULT_BUDGET_BYTES - policy.DEFAULT_SAFETY_MARGIN_BYTES - (390_000_000 + 227_000_000)
        b2_pad = target_b2 - sum(int(c["size_in_bytes"]) for c in b2_rows_base)
        self.assertGreater(b2_pad, 0)
        rows_b2 = b2_rows_base + [_cache_entry(6600, "pr-b2-pad", b2_pad, ref="refs/pull/996/merge", age_days=1.0)]
        total_b2 = sum(int(c["size_in_bytes"]) for c in rows_b2)
        self.assertEqual(total_b2, target_b2)

        seen_b2_reserved = False
        seen_b2_full = False
        for stride in strides:
            full_hits = 0
            reserved_hits = 0
            for step in range(102):
                p = policy.compute_budget_plan(
                    caches=rows_b2,
                    usage_bytes=total_b2,
                    usage_count=len(rows_b2),
                    now_epoch=NOW_EPOCH,
                    cpp_hash=b2_hash,
                    run_number=1 + step * stride,
                )
                self.assertEqual(p.reason, "ok")
                self.assertEqual(p.msys2_allow_map, {"msys2-release": 390_000_000})
                self.assertEqual(sum(p.allow_map.values()), 227_000_000)
                self.assertLessEqual(
                    p.current_used_bytes
                    + sum(p.allow_map.values())
                    + sum(p.msys2_allow_map.values())
                    + p.dynamic_reserve_bytes
                    + policy.DEFAULT_SAFETY_MARGIN_BYTES,
                    policy.DEFAULT_BUDGET_BYTES,
                )
                wmr_grant = p.allow_map.get("windows-mingw-release", 0)
                if wmr_grant >= 55_000_000:
                    self.assertEqual(wmr_grant, 227_000_000)
                    full_hits += 1
                    seen_b2_full = True
                elif wmr_grant == 54_130_000:
                    self.assertEqual(p.allow_map.get("linux-gcc-debug"), 172_870_000)
                    reserved_hits += 1
                    seen_b2_reserved = True
            self.assertGreaterEqual(
                full_hits,
                2,
                f"B2 stride={stride}: Tier 3 WinRel got only {full_hits}/102 runs with >= 55 MB",
            )
            self.assertGreaterEqual(
                reserved_hits,
                2,
                f"B2 stride={stride}: Tier 3 WinRel reserved Tier 2 only {reserved_hits}/102 runs",
            )
        self.assertTrue(seen_b2_reserved and seen_b2_full)

        # Prove prune-and-decide rejects 55 MB under 54.13 MB reserved grant and saves under 227 MB full grant.
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            ccache_dir = tmp / ".ccache"
            ccache_dir.mkdir()
            fake_bin = _write_fake_ccache(
                tmp,
                "import sys\n"
                "if sys.argv[1:] == ['--print-stats']:\n"
                "    print('direct_cache_hit\\t500\\npreprocessed_cache_hit\\t0\\ncache_miss\\t80')\n",
            )
            with (
                mock.patch.object(policy, "dir_size_bytes", return_value=110_000_000),
                mock.patch.object(policy, "measure_zstd_tar_bytes", return_value=55_000_000),
                contextlib.redirect_stderr(io.StringIO()),
            ):
                dec_res = policy.prune_and_decide(
                    preset="windows-mingw-release",
                    ccache_dir=ccache_dir,
                    ref="refs/heads/main",
                    allow_json=json.dumps({"windows-mingw-release": 54_130_000}),
                    matched_key="ccache-windows-mingw-release-old",
                    build_start_epoch=1000,
                    now_epoch=1200,
                    ccache_bin=str(fake_bin),
                )
                dec_full = policy.prune_and_decide(
                    preset="windows-mingw-release",
                    ccache_dir=ccache_dir,
                    ref="refs/heads/main",
                    allow_json=json.dumps({"windows-mingw-release": 227_000_000}),
                    matched_key="ccache-windows-mingw-release-old",
                    build_start_epoch=1000,
                    now_epoch=1200,
                    ccache_bin=str(fake_bin),
                )
            self.assertEqual((dec_res.should_save, dec_res.reason), (False, "size-cap-exceeded"))
            self.assertEqual((dec_full.should_save, dec_full.reason), (True, "miss-threshold"))

    def test_pruned_min_req_with_weekly_seed_reserve_stays_within_10gb(self) -> None:
        main_21, total_8190 = self._live_main_21_caches_8190mb()
        settings = policy.ci_msys2.read_config()
        self.assertEqual(settings["weekly_seed_cap_bytes"], 300_000_000)
        idle = {"total_count": 0, "workflow_runs": []}

        def _make_http(rows: list[dict[str, object]], used: int):
            listing = {"total_count": len(rows), "actions_caches": rows}
            usage = {"active_caches_count": len(rows), "active_caches_size_in_bytes": used}

            def fake_http(url: str, _token: str, _timeout: float) -> tuple[int, object]:
                if "/actions/caches?" in url:
                    return 200, listing
                if url.endswith("/actions/cache/usage"):
                    return 200, usage
                return 200, idle

            return fake_http

        def _assert_unified_cap(plan: policy.BudgetPlan, expected_dynamic: int) -> None:
            self.assertEqual(plan.weekly_seed_reserve_bytes, 300_000_000)
            self.assertEqual(plan.dynamic_reserve_bytes, expected_dynamic)
            projected = (
                plan.current_used_bytes
                + sum(plan.allow_map.values())
                + sum(plan.msys2_allow_map.values())
                + plan.weekly_seed_reserve_bytes
                + plan.dynamic_reserve_bytes
                + policy.DEFAULT_SAFETY_MARGIN_BYTES
            )
            self.assertLessEqual(projected, policy.DEFAULT_BUDGET_BYTES)

        with tempfile.TemporaryDirectory() as tmp:
            config = Path(tmp) / "msys2-ci.json"
            config.write_text(json.dumps({**settings, "publish_enabled": True, "ci_source": "cache"}), encoding="utf-8")

            # 1. Steady-state 8,190,256,915 B with publish_enabled=True (300 MB weekly reserve),
            # both with all non-ccache entries present and with setup-uv missing (+250 MB dynamic reserve).
            for missing_setup_uv, exp_dyn in ((False, 0), (True, 250_000_000)):
                rows = [dict(c) for c in main_21]
                if missing_setup_uv:
                    for entry in rows:
                        if str(entry["key"]).startswith("setup-uv-"):
                            entry["ref"] = "refs/pull/42/merge"
                http = _make_http(rows, total_8190)
                seen_presets: set[str] = set()
                for run_num in range(1, 31):
                    p = policy.plan_budget(
                        repo="owner/repo",
                        ref="refs/heads/main",
                        event="push",
                        sha=MAIN_SHA,
                        token="test",
                        cpp_hash="weeklycoord00001",
                        run_number=run_num,
                        msys2_config=config,
                        remote_main_sha=MAIN_SHA,
                        now_epoch=NOW_EPOCH,
                        http_get=http,
                    )
                    self.assertEqual(p.reason, "ok")
                    _assert_unified_cap(p, exp_dyn)
                    seen_presets.update(p.allow_map.keys())
                if missing_setup_uv:
                    self.assertEqual(seen_presets, {"windows-mingw-release", "windows-mingw-control"})
                else:
                    self.assertIn("linux-gcc-control", seen_presets)
                    self.assertEqual(seen_presets, set(policy.PRESET_ORDER))

            # 2. Exact Windows ±1 B boundary with publish_enabled=True (300 MB weekly + 200 MB margin = 500 MB):
            # 9,400,000,001 B -> remaining 99,999,999 B (denied); 9,400,000,000 B -> 100,000,000 B (admitted).
            for rem, exp_reason in ((99_999_999, "budget-too-small"), (100_000_000, "ok")):
                target_used = policy.DEFAULT_BUDGET_BYTES - policy.DEFAULT_SAFETY_MARGIN_BYTES - 300_000_000 - rem
                rows = [dict(c) for c in main_21] + [
                    _cache_entry(6200, "pr-weekly-pad", target_used - total_8190, ref="refs/pull/992/merge")
                ]
                p = policy.plan_budget(
                    repo="owner/repo",
                    ref="refs/heads/main",
                    event="push",
                    sha=MAIN_SHA,
                    token="test",
                    cpp_hash="weeklybound00001",
                    run_number=5,
                    msys2_config=config,
                    remote_main_sha=MAIN_SHA,
                    now_epoch=NOW_EPOCH,
                    http_get=_make_http(rows, target_used),
                )
                self.assertEqual(p.remaining_budget_bytes, rem)
                self.assertEqual(p.reason, exp_reason)
                _assert_unified_cap(p, 0)
                if rem == 99_999_999:
                    self.assertEqual((p.allow_map, p.msys2_allow_map), ({}, {}))
                else:
                    self.assertEqual(len(p.allow_map), 1)
                    self.assertTrue(all(k.startswith("windows-") for k in p.allow_map))

            # 3. GHCR mode (ci_source="ghcr", publish_enabled=True) at 9,136,935,974 B with adopted
            # Windows v2 entries: remaining = 363,064,026 B, all 9 presets rotate within 10 GB.
            env_id = "a" * 16
            config.write_text(json.dumps({**settings, "publish_enabled": True, "ci_source": "ghcr"}), encoding="utf-8")
            ghcr_rows = [dict(c) for c in main_21]
            for entry in ghcr_rows:
                key = str(entry["key"])
                for win_preset in ("windows-mingw-release", "windows-mingw-control"):
                    if key.startswith(f"ccache-{win_preset}-"):
                        entry["key"] = f"ccache-msys2-v2-{win_preset}-{env_id}-gcc-oldhash000000000"
            ghcr_rows.append(
                _cache_entry(6201, "pr-ghcr-pad", 9_136_935_974 - total_8190, ref="refs/pull/993/merge")
            )
            ghcr_http = _make_http(ghcr_rows, 9_136_935_974)
            seen_ghcr: set[str] = set()
            for run_num in range(1, 31):
                p = policy.plan_budget(
                    repo="owner/repo",
                    ref="refs/heads/main",
                    event="push",
                    sha=MAIN_SHA,
                    token="test",
                    cpp_hash="weeklyghcr000001",
                    run_number=run_num,
                    msys2_config=config,
                    msys2_env_id=env_id,
                    remote_main_sha=MAIN_SHA,
                    now_epoch=NOW_EPOCH,
                    http_get=ghcr_http,
                )
                self.assertEqual(p.reason, "ok")
                self.assertEqual(p.msys2_allow_map, {})
                self.assertEqual(p.remaining_budget_bytes, 363_064_026)
                _assert_unified_cap(p, 0)
                seen_ghcr.update(p.allow_map.keys())
            self.assertEqual(seen_ghcr, set(policy.PRESET_ORDER))

            # 4. Tight-budget S1 (9,199,534,802 B -> remaining 300.5 MB) and S2 (9,253,238,953 B ->
            # remaining 246.8 MB) with publish_enabled=True (300 MB weekly reserve, ci_source="cache"):
            # neither tight-budget pairing nor Tier 3 reserve ever breaches decimal 10 GB.
            config.write_text(json.dumps({**settings, "publish_enabled": True, "ci_source": "cache"}), encoding="utf-8")
            for label, target_used, exact_wins in (
                ("s1-weekly", 9_199_534_802, {"windows-mingw-control"}),
                ("s2-weekly", 9_253_238_953, {"windows-mingw-release", "windows-mingw-control"}),
            ):
                weekly_hash = "weeklytight00001"
                tight_rows = [dict(c) for c in main_21]
                for entry in tight_rows:
                    for win_preset in exact_wins:
                        if str(entry["key"]).startswith(f"ccache-{win_preset}-"):
                            entry["key"] = f"ccache-{win_preset}-comp1234-{weekly_hash}"
                tight_rows.append(
                    _cache_entry(6202, "pr-weekly-tight-pad", target_used - total_8190, ref="refs/pull/994/merge")
                )
                tight_http = _make_http(tight_rows, target_used)
                for run_num in range(1, 25):
                    p = policy.plan_budget(
                        repo="owner/repo",
                        ref="refs/heads/main",
                        event="push",
                        sha=MAIN_SHA,
                        token="test",
                        cpp_hash=weekly_hash,
                        run_number=run_num,
                        msys2_config=config,
                        remote_main_sha=MAIN_SHA,
                        now_epoch=NOW_EPOCH,
                        http_get=tight_http,
                    )
                    self.assertEqual(p.reason, "ok", label)
                    self.assertEqual(p.msys2_allow_map, {}, label)
                    _assert_unified_cap(p, 0)

    def test_sha256_tier2_ordering_avoids_stride_aliasing_for_strides_1_7_9_18(self) -> None:
        # Under 8.184 GB steady state (remaining 1.616 GB, 836 MB after 2 x 390 MB MSYS2 reserves),
        # all 7 Linux presets (including linux-gcc-control via the 350 MB pruned admission floor)
        # enter allow_map across strides 1, 2, 4, 7, 9, and 18 (zero stride aliasing / starvation).
        caches, total = self._steady_state_8184mb()
        expected_linux = {
            "linux-gcc-control",
            "linux-gcc-debug",
            "linux-gcc-release",
            "linux-clang-asan",
            "linux-clang-tsan",
            "linux-gcc-static",
            "linux-oldest-cmake",
        }
        for stride in (1, 2, 4, 7, 9, 18):
            seen: set[str] = set()
            for step in range(60):
                plan = policy.compute_budget_plan(
                    caches=caches,
                    usage_bytes=total,
                    usage_count=len(caches),
                    now_epoch=NOW_EPOCH,
                    cpp_hash="newhash000000001",
                    run_number=100 + step * stride,
                )
                self.assertEqual(plan.reason, "ok")
                self.assertEqual(plan.remaining_budget_bytes, 1_616_000_000)
                self.assertLessEqual(
                    sum(plan.allow_map.values()) + sum(plan.msys2_allow_map.values()),
                    1_616_000_000,
                )
                seen.update(plan.allow_map.keys())
            missing = expected_linux - seen
            self.assertEqual(missing, set(), f"stride={stride} starved presets: {missing}")

    def test_exact_hit_tier3_demotion_mixed_refresh_and_large_control_admitted_when_space_opens(self) -> None:
        new_hash = "deadbeef01234567"
        caches, total = self._steady_state_8184mb(
            cpp_hashes={"windows-mingw-release": new_hash, "windows-mingw-control": new_hash}
        )
        # Pick a run where Weyl leader falls inside Tier 2 (7 of 9 fitting presets) -> leftover
        # budget stays in Tier 2 ahead of Tier 3 exact-hit Windows presets.
        t2_leader_run = next(r for r in range(50) if policy._weyl_leader_index(r, 9) < 7)
        plan = policy.compute_budget_plan(
            caches=caches,
            usage_bytes=total,
            usage_count=len(caches),
            now_epoch=NOW_EPOCH,
            cpp_hash=new_hash,
            run_number=t2_leader_run,
        )
        self.assertIn("windows-mingw-release", plan.skipped_exact_hit)
        self.assertIn("windows-mingw-control", plan.skipped_exact_hit)
        self.assertNotIn("windows-mingw-release", plan.allow_map)
        self.assertNotIn("windows-mingw-control", plan.allow_map)
        self.assertTrue(any(p.startswith("linux-") for p in plan.allow_map))

        # Mixed Tier 2 (only linux-gcc-debug on old cpp_hash, never saves below-threshold) +
        # Tier 3 (other 8 presets match current cpp_hash, e.g. compiler upgrade):
        # Across EVERY stride (1, 2, 4, 7, 9, 18) and EVERY sliding 102-run window across start
        # points in range(1, 500), ALL 9 fitting presets (including linux-gcc-control,
        # linux-clang-asan, and windows-mingw-release) MUST have ZERO starvation windows and
        # bounded gap <= 25 runs!
        tier3_hashes = {p: new_hash for p in policy.PRESET_ORDER if p != "linux-gcc-debug"}
        caches_mix, total_mix = self._steady_state_8184mb(cpp_hashes=tier3_hashes)
        expected_fitting = list(policy.PRESET_ORDER)
        for stride in (1, 2, 4, 7, 9, 18):
            seq_len = 500 + 102
            admitted_per_step: list[set[str]] = []
            last_seen = {p: -1 for p in expected_fitting}
            max_gap = {p: 0 for p in expected_fitting}
            for step in range(seq_len):
                p_mix = policy.compute_budget_plan(
                    caches=caches_mix,
                    usage_bytes=total_mix,
                    usage_count=len(caches_mix),
                    now_epoch=NOW_EPOCH,
                    cpp_hash=new_hash,
                    run_number=1 + step * stride,
                )
                self.assertLessEqual(
                    sum(p_mix.allow_map.values()) + sum(p_mix.msys2_allow_map.values()),
                    p_mix.remaining_budget_bytes,
                )
                keys = set(p_mix.allow_map.keys())
                admitted_per_step.append(keys)
                for p in expected_fitting:
                    if p in keys:
                        if last_seen[p] != -1:
                            max_gap[p] = max(max_gap[p], step - last_seen[p])
                        last_seen[p] = step

            for p in expected_fitting:
                self.assertLessEqual(max_gap[p], 25, f"stride={stride} preset={p} exceeded gap 25: {max_gap[p]}")
                # Verify 0 starvation windows across all 500 sliding 102-run windows!
                prefix = [0]
                for keys in admitted_per_step:
                    prefix.append(prefix[-1] + (1 if p in keys else 0))
                zero_windows = sum(1 for start in range(500) if prefix[start + 102] - prefix[start] == 0)
                self.assertEqual(zero_windows, 0, f"stride={stride} preset={p} had {zero_windows} zero-grant 102-run windows")

        # Free space so remaining after 780 MB MSYS2 reserve >= 2.10 GB -> linux-gcc-control gets
        # its full 2.10 GB hard_cap grant when it leads (and may also get >= 350 MB leftover grants).
        caches_open, _ = self._steady_state_8184mb()
        for i in range(9):
            caches_open[i]["size_in_bytes"] = 10_000_000
        total_open = sum(int(c["size_in_bytes"]) for c in caches_open)
        self.assertLessEqual(total_open, 6_920_000_000)
        admitted_control_full = False
        for run_num in range(60):
            p_open = policy.compute_budget_plan(
                caches=caches_open,
                usage_bytes=total_open,
                usage_count=len(caches_open),
                now_epoch=NOW_EPOCH,
                cpp_hash="openhash00000001",
                run_number=run_num,
            )
            if p_open.allow_map.get("linux-gcc-control") == 2_100_000_000:
                admitted_control_full = True
                break
        self.assertTrue(
            admitted_control_full,
            "linux-gcc-control never received full 2.1 GB hard_cap grant even with >= 2.1 GB free after MSYS2",
        )

    def test_unsaved_cold_recovery_beats_existing_caches(self) -> None:
        caches, total = self._steady_state_8184mb(exclude_presets={"linux-gcc-debug"})
        # Pad non-ccache so remaining is exactly 900 MB (fits unsaved linux-gcc-debug 860 MB when Tier 1b leads).
        pad = (10_000_000_000 - policy.DEFAULT_SAFETY_MARGIN_BYTES - 900_000_000) - total
        caches[0]["size_in_bytes"] = int(caches[0]["size_in_bytes"]) + pad
        total = sum(int(c["size_in_bytes"]) for c in caches)
        ccache_first_run = next(r for r in range(50) if not policy._msys2_before_unsaved_ccache(r))
        plan = policy.compute_budget_plan(
            caches=caches,
            usage_bytes=total,
            usage_count=len(caches),
            now_epoch=NOW_EPOCH,
            cpp_hash="cold000000000001",
            run_number=ccache_first_run,
        )
        self.assertEqual(plan.remaining_budget_bytes, 900_000_000)
        self.assertEqual(plan.allow_map, {"linux-gcc-debug": 860_000_000})

    def test_sequential_saves_exhaust_budget_and_recover_after_expiry(self) -> None:
        caches_r1, total_r1 = self._steady_state_8184mb()
        p1 = policy.compute_budget_plan(
            caches=caches_r1, usage_bytes=total_r1, usage_count=len(caches_r1), now_epoch=NOW_EPOCH, run_number=1
        )
        self.assertEqual(p1.reason, "ok")
        self.assertTrue(p1.allow_map or p1.msys2_allow_map)

        # After uploads push usage to 9.72 GB (remaining 80 MB < 100 MB Windows floor) -> no slot fits -> {}
        caches_r2 = caches_r1 + [_cache_entry(5000, "ccache-uploaded-r1", 9_720_000_000 - total_r1, age_days=0.01)]
        p2 = policy.compute_budget_plan(
            caches=caches_r2, usage_bytes=9_720_000_000, usage_count=len(caches_r2), now_epoch=NOW_EPOCH, run_number=2
        )
        self.assertEqual(p2.allow_map, {})
        self.assertEqual(p2.msys2_allow_map, {})
        self.assertEqual(p2.reason, "budget-too-small")

        # After expiry brings usage back to 7.4 GB -> recovers.
        caches_r3 = [dict(c) for c in caches_r1]
        for i in range(9):
            caches_r3[i]["size_in_bytes"] = 63_000_000
        total_r3 = sum(int(c["size_in_bytes"]) for c in caches_r3)
        p3 = policy.compute_budget_plan(
            caches=caches_r3, usage_bytes=total_r3, usage_count=len(caches_r3), now_epoch=NOW_EPOCH, run_number=3
        )
        self.assertEqual(p3.reason, "ok")
        self.assertGreaterEqual(len(p3.allow_map), 2)

    def test_dynamic_non_ccache_reserve_absent_vs_present(self) -> None:
        caches_present, total_present = self._steady_state_8184mb()
        plan_present = policy.compute_budget_plan(
            caches=caches_present, usage_bytes=total_present, usage_count=len(caches_present), now_epoch=NOW_EPOCH
        )
        self.assertEqual(plan_present.dynamic_reserve_bytes, 0)
        self.assertEqual(plan_present.missing_non_ccache, ())

        # Move node-modules and setup-uv off refs/heads/main onto a PR ref -> reserve 250M + 250M = 500M.
        caches_missing = []
        for entry in caches_present:
            cloned = dict(entry)
            if str(cloned["key"]).startswith(("node-modules-", "setup-uv-")):
                cloned["ref"] = "refs/pull/42/merge"
            caches_missing.append(cloned)
        plan_missing = policy.compute_budget_plan(
            caches=caches_missing, usage_bytes=total_present, usage_count=len(caches_missing), now_epoch=NOW_EPOCH
        )
        self.assertEqual(plan_missing.dynamic_reserve_bytes, 500_000_000)
        self.assertEqual(set(plan_missing.missing_non_ccache), {"node-modules", "setup-uv"})

    def test_api_pagination_only_queries_cache_endpoints(self) -> None:
        non_ccache = _make_non_ccache_main_entries(size_each=50_000_000)  # 9 entries
        msys2 = _make_msys2_main_entries(release_size=380_000_000, control_size=380_000_000)  # 2 entries
        pr_caches = [_cache_entry(3000 + i, f"pr-temp-{i}", 10_000_000, ref=f"refs/pull/{i}/merge") for i in range(114)]
        all_125 = non_ccache + msys2 + pr_caches
        total_bytes = sum(int(c["size_in_bytes"]) for c in all_125)
        requested_urls: list[str] = []

        def fake_http(url: str, _token: str, _timeout: float) -> tuple[int, object]:
            requested_urls.append(url)
            if "/actions/workflows/" in url:
                return 404, {"message": "Not Found"}
            if url.endswith("&page=1"):
                return 200, {"total_count": 125, "actions_caches": all_125[:100]}
            if url.endswith("&page=2"):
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

    def test_both_run_lists_can_lag_without_double_allocating_seed_capacity(self) -> None:
        idle = {"total_count": 0, "workflow_runs": []}
        observed = dict.fromkeys(policy.ci_msys2.ACTIVE_STATES, idle)
        used = 8_700_000_000
        settings = policy.ci_msys2.read_config()
        with tempfile.TemporaryDirectory() as tmp:
            config = Path(tmp) / "settings.json"
            for missing in (False, True):
                rows = _make_non_ccache_main_entries()
                if missing:
                    rows.pop()
                rows.append(_cache_entry(1, "ccache-linux-gcc-static-old", 20_000_000))
                rows.append(_cache_entry(2, "other", used - sum(int(row["size_in_bytes"]) for row in rows)))
                listing = {"total_count": len(rows), "actions_caches": rows}
                usage = {"active_caches_count": len(rows), "active_caches_size_in_bytes": used}

                def get(url, token, timeout):
                    if "/actions/caches?" in url:
                        return 200, listing
                    if url.endswith("/actions/cache/usage"):
                        return 200, usage
                    return 200, idle

                for enabled, cap in ((False, 300_000_000), (True, 300_000_000), (True, 250_000_000)):
                    current = {**settings, "publish_enabled": enabled, "weekly_seed_cap_bytes": cap}
                    config.write_text(json.dumps(current), encoding="utf-8")
                    main = policy.plan_budget(
                        repo="owner/repo", ref="refs/heads/main", event="push", sha=MAIN_SHA,
                        token="test", remote_main_sha=MAIN_SHA, now_epoch=NOW_EPOCH,
                        http_get=get, msys2_config=config,
                    )
                    grants = sum(main.allow_map.values()) + sum(main.msys2_allow_map.values())
                    self.assertGreater(grants, 0)
                    self.assertEqual(main.weekly_seed_reserve_bytes, cap if enabled else 0)
                    self.assertEqual(main.dynamic_reserve_bytes, 250_000_000 if missing else 0)
                    if not enabled:
                        unchanged = policy.compute_budget_plan(caches=rows, usage_bytes=used,
                                                               usage_count=len(rows), now_epoch=NOW_EPOCH)
                        self.assertEqual(main, unchanged)
                        if not missing:
                            self.assertEqual(grants, 1_100_000_000)
                        continue
                    for candidate in (116_300_000, cap, cap + 1, 350_000_000):
                        weekly = policy.ci_msys2.check_cache_budget(listing, usage, candidate, current, **observed)
                        self.assertEqual(weekly["allow_seed"], candidate <= cap)
                        if weekly["allow_seed"]:
                            total = used + grants + main.dynamic_reserve_bytes + candidate
                            self.assertLessEqual(total + 200_000_000, 10_000_000_000)
                            if not missing and candidate == cap:
                                self.assertEqual(total, 9_800_000_000)

    def test_weekly_coordination_only_when_enabled_and_never_cancels(self) -> None:
        states = ("queued", "in_progress", "waiting", "requested", "pending")
        idle = (200, {"total_count": 0, "workflow_runs": []})
        urls = []
        responses = {}

        def fake_http(url, token, timeout):
            urls.append(url)
            if "/actions/caches?" in url:
                return 200, {"total_count": 0, "actions_caches": []}
            if url.endswith("/actions/cache/usage"):
                return 200, {"active_caches_size_in_bytes": 0, "active_caches_count": 0}
            state = url.split("&status=")[1].split("&")[0]
            result = responses.get(state, idle)
            if isinstance(result, Exception):
                raise result
            return result

        with tempfile.TemporaryDirectory() as tmp:
            config = Path(tmp) / "settings.json"
            settings = json.loads((ROOT / ".github/msys2-ci.json").read_bytes())
            def plan(**options):
                urls.clear()
                return policy.plan_budget(
                    repo="owner/repo", ref="refs/heads/main", event="push", sha=MAIN_SHA,
                    token="test", remote_main_sha=MAIN_SHA, now_epoch=NOW_EPOCH,
                    http_get=fake_http, msys2_config=config, **options,
                )

            self.assertEqual(plan().reason, "invalid-msys2-config")
            config.write_text(json.dumps({**settings, "publish_enabled": False}), encoding="utf-8")
            self.assertTrue(plan().allow_map)
            self.assertFalse(any("/workflows/" in url for url in urls))

            config.write_text(json.dumps({**settings, "publish_enabled": True}), encoding="utf-8")
            self.assertTrue(plan().allow_map)
            endpoint = "https://api.github.com/repos/owner/repo/actions/workflows/msys2-weekly.yml/runs"
            self.assertCountEqual([u for u in urls if "/workflows/" in u],
                                  [f"{endpoint}?branch=main&status={state}&per_page=1" for state in states])
            for state in states:
                for response in ((200, {"total_count": 1, "workflow_runs": [{"status": state}]}),
                                 (403, {}), (404, {}), (503, {}), TimeoutError(), (200, {}),
                                 (200, {"total_count": False, "workflow_runs": []}),
                                 (200, {"total_count": 0, "workflow_runs": [{"status": state}]})):
                    with self.subTest(state=state, response=response):
                        responses[state] = response
                        blocked = plan()
                        self.assertEqual((blocked.allow_map, blocked.msys2_allow_map), ({}, {}))
                        self.assertFalse(any("cancel" in u for u in urls))
                    responses.clear()

            config.write_text(json.dumps({**settings, "ci_source": "ghcr"}), encoding="utf-8")
            self.assertEqual(plan().reason, "missing-msys2-env-id")
            adopted = plan(msys2_env_id="b" * 16)
            self.assertTrue(adopted.allow_map)
            self.assertEqual(adopted.msys2_allow_map, {})

    def test_ghcr_removes_only_normal_compiler_grants(self):
        def fake_http(url, *_):
            if "/actions/caches?" in url:
                return 200, {"total_count": 0, "actions_caches": []}
            if url.endswith("/actions/cache/usage"):
                return 200, {"active_caches_size_in_bytes": 0, "active_caches_count": 0}
            self.assertIn("/workflows/msys2-weekly.yml/", url)
            return 200, {"total_count": 0, "workflow_runs": []}

        with tempfile.TemporaryDirectory() as tmp:
            compiler = Path(tmp) / "compiler.json"
            windows = Path(tmp) / "windows.json"
            defaults = json.loads((ROOT / ".github/ccache-ci.json").read_bytes())
            msys = json.loads((ROOT / ".github/msys2-ci.json").read_bytes())
            windows.write_text(json.dumps(dict(msys, publish_enabled=True)))

            def plan(**opts):
                return policy.plan_budget(repo="owner/repo", ref="refs/heads/main", event="push",
                                          sha=MAIN_SHA, token="test", remote_main_sha=MAIN_SHA,
                                          http_get=fake_http, msys2_config=windows, **opts)

            legacy = plan()
            self.assertTrue(legacy.allow_map)
            self.assertEqual(plan(ccache_config=compiler).reason, "invalid-ccache-config")
            compiler.write_text(json.dumps(dict(defaults, ccache_source="cache")))
            self.assertEqual(plan(ccache_config=compiler), legacy)
            for cfg in (ROOT / ".github/ccache-ci.json", False, True):
                if isinstance(cfg, bool):
                    compiler.write_text(json.dumps(dict(defaults, ccache_source="ghcr", publish_enabled=cfg)))
                    target = compiler
                else:
                    target = cfg
                actual = plan(ccache_config=target)
                self.assertEqual(actual.allow_map, {})
                self.assertEqual(actual.msys2_allow_map, legacy.msys2_allow_map)
                self.assertEqual(len(actual.msys2_allow_map), 2)
                self.assertEqual(actual.dynamic_reserve_bytes, legacy.dynamic_reserve_bytes)
                self.assertEqual(actual.weekly_seed_reserve_bytes, 300_000_000)
                self.assertEqual(actual.remaining_budget_bytes + actual.dynamic_reserve_bytes
                                 + actual.weekly_seed_reserve_bytes, 9_800_000_000)

    def test_only_adopted_windows_namespace_contributes_to_age_and_exact_hit(self) -> None:
        preset = "windows-mingw-release"
        cpp_hash = "d" * 16
        env_id = "a" * 16
        caches = [
            _cache_entry(1, f"ccache-{preset}-legacy-{cpp_hash}", 100, age_days=1),
            _cache_entry(2, f"ccache-msys2-v2-{preset}-{'b' * 16}-gcc-{cpp_hash}", 200, age_days=2),
            _cache_entry(3, f"ccache-msys2-v2-{preset}-{env_id}-gcc-old", 300, age_days=3),
            _cache_entry(4, f"ccache-linux-gcc-debug-gcc-{cpp_hash}", 400, age_days=4),
        ]
        plan = policy.compute_budget_plan(caches=caches, usage_bytes=1000, usage_count=4, now_epoch=NOW_EPOCH,
                                          cpp_hash=cpp_hash, msys2_env_id=env_id)
        self.assertEqual(plan.current_used_bytes, 1000)
        self.assertEqual(plan.cache_ages_days[preset], 3)
        self.assertEqual(plan.skipped_exact_hit, ("linux-gcc-debug",))
        self.assertFalse(plan.msys2_allow_map)

    def test_pagination_drift_duplicate_id_usage_count_and_malformed_payloads(self) -> None:
        items_100 = [_cache_entry(i, f"k-{i}", 1_000_000) for i in range(1, 101)]
        item_101 = _cache_entry(101, "k-101", 1_000_000)

        # 1. total_count changes across pages (101 on page 1 -> 102 on page 2 with duplicate ID 100)
        def fake_total_drift(url: str, _t: str, _to: float) -> tuple[int, object]:
            if url.endswith("&page=1"):
                return 200, {"total_count": 101, "actions_caches": items_100}
            if url.endswith("&page=2"):
                return 200, {"total_count": 102, "actions_caches": [items_100[-1], item_101]}
            return 200, {"active_caches_size_in_bytes": 102_000_000, "active_caches_count": 102}

        with contextlib.redirect_stderr(io.StringIO()):
            p_drift = policy.plan_budget(
                repo="o/r", ref="refs/heads/main", event="push", sha=MAIN_SHA, token="t",
                remote_main_sha=MAIN_SHA, http_get=fake_total_drift,
            )
        self.assertEqual((p_drift.allow_map, p_drift.msys2_allow_map, p_drift.reason), ({}, {}, "api-pagination-drift"))

        # 2. Constant total_count=102 but duplicate ID 100 across pages
        def fake_dup_id(url: str, _t: str, _to: float) -> tuple[int, object]:
            if url.endswith("&page=1"):
                return 200, {"total_count": 102, "actions_caches": items_100}
            if url.endswith("&page=2"):
                return 200, {"total_count": 102, "actions_caches": [items_100[-1], item_101]}
            return 200, {"active_caches_size_in_bytes": 102_000_000, "active_caches_count": 102}

        with contextlib.redirect_stderr(io.StringIO()):
            p_dup = policy.plan_budget(
                repo="o/r", ref="refs/heads/main", event="push", sha=MAIN_SHA, token="t",
                remote_main_sha=MAIN_SHA, http_get=fake_dup_id,
            )
        self.assertEqual((p_dup.allow_map, p_dup.reason), ({}, "api-pagination-drift"))

        # 3. Final unique count != total_count (truncated page 2)
        def fake_trunc(url: str, _t: str, _to: float) -> tuple[int, object]:
            if url.endswith("&page=1"):
                return 200, {"total_count": 105, "actions_caches": items_100}
            return 200, {"total_count": 105, "actions_caches": []}

        with contextlib.redirect_stderr(io.StringIO()):
            p_trunc = policy.plan_budget(
                repo="o/r", ref="refs/heads/main", event="push", sha=MAIN_SHA, token="t",
                remote_main_sha=MAIN_SHA, http_get=fake_trunc,
            )
        self.assertEqual((p_trunc.allow_map, p_trunc.reason), ({}, "api-pagination-drift"))

        # 4. Wild usage_count divergence (999 vs 101) -> api-usage-count-mismatch
        all_101 = items_100 + [item_101]
        with contextlib.redirect_stderr(io.StringIO()):
            p_cnt = policy.compute_budget_plan(
                caches=all_101, usage_bytes=101_000_000, usage_count=999, now_epoch=NOW_EPOCH
            )
        self.assertEqual((p_cnt.allow_map, p_cnt.msys2_allow_map, p_cnt.reason), ({}, {}, "api-usage-count-mismatch"))

        # 4b. Byte-size divergence with matching count (listed 1.8 GB vs usage 8.0 GB) -> api-usage-mismatch
        caches_1800 = _make_non_ccache_main_entries(size_each=200_000_000)  # 9 * 200M = 1.8 GB
        with contextlib.redirect_stderr(io.StringIO()):
            p_size_mismatch = policy.compute_budget_plan(
                caches=caches_1800, usage_bytes=8_000_000_000, usage_count=len(caches_1800), now_epoch=NOW_EPOCH
            )
        self.assertEqual(
            (p_size_mismatch.allow_map, p_size_mismatch.msys2_allow_map, p_size_mismatch.reason),
            ({}, {}, "api-usage-mismatch"),
        )

        # 5. Small usage_count drift (<= 2) + small size drift -> accepted conservatively
        caches_8, total_8 = self._steady_state_8184mb()
        p_ok = policy.compute_budget_plan(
            caches=caches_8, usage_bytes=total_8 + 200_000_000, usage_count=len(caches_8) + 1, now_epoch=NOW_EPOCH
        )
        self.assertEqual(p_ok.reason, "ok")
        self.assertEqual(p_ok.current_used_bytes, total_8 + 200_000_000)

        # 6. Malformed created_at, invalid TZ offsets (+00:99, +25:00), missing version/last_accessed_at, huge int
        bad_entries = [
            ("bad-created-at", {**_cache_entry(1, "k", 100), "created_at": "not-an-iso-date"}),
            ("bad-tz-minute-99", {**_cache_entry(1, "k", 100), "created_at": "2026-02-20T00:00:00+00:99"}),
            ("bad-tz-hour-25", {**_cache_entry(1, "k", 100), "created_at": "2026-02-20T00:00:00+25:00"}),
            ("bad-last-accessed-tz", {**_cache_entry(1, "k", 100), "last_accessed_at": "2026-02-20T00:00:00+00:99"}),
            ("missing-version", {k: v for k, v in _cache_entry(1, "k", 100).items() if k != "version"}),
            ("missing-last-accessed", {k: v for k, v in _cache_entry(1, "k", 100).items() if k != "last_accessed_at"}),
            ("huge-size-int", {**_cache_entry(1, "k", 100), "size_in_bytes": 10**400}),
        ]
        for label, bad in bad_entries:
            with self.subTest(label=label), contextlib.redirect_stderr(io.StringIO()):
                p_bad = policy.compute_budget_plan(caches=[bad], usage_bytes=100, usage_count=1, now_epoch=NOW_EPOCH)
            self.assertEqual((p_bad.allow_map, p_bad.msys2_allow_map, p_bad.reason), ({}, {}, "api-invalid-payload"), label)

        # Huge usage_bytes (10**400) must fail-closed without OverflowError!
        with contextlib.redirect_stderr(io.StringIO()):
            p_huge = policy.compute_budget_plan(
                caches=[_cache_entry(1, "k", 100)], usage_bytes=10**400, usage_count=1, now_epoch=NOW_EPOCH
            )
        self.assertEqual((p_huge.allow_map, p_huge.reason), ({}, "api-invalid-payload"))

    def test_stale_sha_and_non_main_or_pr_suppression(self) -> None:
        called = False

        def must_not_call(_url: str, _token: str, _timeout: float) -> tuple[int, object]:
            nonlocal called
            called = True
            return 200, {}

        p_pr = policy.plan_budget(
            repo="o/r", ref="refs/pull/42/merge", event="pull_request", sha=MAIN_SHA, token="t",
            remote_main_sha=MAIN_SHA, http_get=must_not_call,
        )
        self.assertEqual((p_pr.allow_map, p_pr.msys2_allow_map, p_pr.reason), ({}, {}, "non-main-or-pr"))

        p_stale = policy.plan_budget(
            repo="o/r", ref="refs/heads/main", event="push", sha=OLD_SHA, token="t",
            remote_main_sha=MAIN_SHA, http_get=must_not_call,
        )
        self.assertEqual((p_stale.allow_map, p_stale.msys2_allow_map, p_stale.reason), ({}, {}, "stale-sha"))

        p_err = policy.plan_budget(
            repo="o/r", ref="refs/heads/main", event="push", sha=MAIN_SHA, token="t",
            resolve_remote_sha_fn=lambda _r, _t: None, http_get=must_not_call,
        )
        self.assertEqual((p_err.allow_map, p_err.reason), ({}, "stale-check-failed"))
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
    sys.exit(0)

if args == ["-s"]:
    if {fail_human_stats!r}:
        sys.exit(1)
    total = {direct + preprocessed + misses}
    hits = {direct + preprocessed}
    if total == 0:
        print("Local storage:\\n  Cache size (GiB): 0.0 / 0.8 ( 0.00%)")
    else:
        print(f"Cacheable calls: {{total}} / {{total}}\\n  Hits: {{hits}} / {{total}}\\n"
              f"    Direct: {direct}\\n    Preprocessed: {preprocessed}\\n  Misses: {misses} / {{total}}\\n"
              f"Local storage:\\n  Cache size (GiB): 0.1 / 0.8 (12.50%)")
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
            ("exact hit", "refs/heads/main", '{"linux-gcc-debug": 500000000}', "ccache-x", True, 700, 0, 0, 1.0, False, "exact-hit"),
            ("cold restore below min_misses saves", "refs/heads/main", '{"linux-gcc-debug": 500000000}', "", False, 0, 0, 5, None, True, "cold-restore"),
            ("small change 2/725 skips", "refs/heads/main", '{"linux-gcc-debug": 500000000}', "ccache-old", False, 723, 0, 2, 1.0, False, "below-threshold"),
            ("small change 8/725 skips", "refs/heads/main", '{"linux-gcc-debug": 500000000}', "ccache-old", False, 717, 0, 8, 1.0, False, "below-threshold"),
            ("threshold 37/725 saves", "refs/heads/main", '{"linux-gcc-debug": 500000000}', "ccache-old", False, 688, 0, 37, 1.0, True, "miss-threshold"),
            ("threshold 20/343 saves", "refs/heads/main", '{"linux-gcc-debug": 500000000}', "ccache-old", False, 323, 0, 20, 1.0, True, "miss-threshold"),
            ("threshold cap 60/2792 saves", "refs/heads/main", '{"linux-gcc-debug": 500000000}', "ccache-old", False, 2732, 0, 60, 1.0, True, "miss-threshold"),
            ("stale age refresh >= 5d saves", "refs/heads/main", '{"linux-gcc-debug": 500000000}', "ccache-old", False, 720, 0, 5, 5.5, True, "stale-refresh"),
            ("zero compilations matched skips", "refs/heads/main", '{"linux-gcc-debug": 500000000}', "ccache-old", False, 0, 0, 0, 1.0, False, "no-compilations"),
            ("zero compilations cold skips", "refs/heads/main", '{"linux-gcc-debug": 500000000}', "", False, 0, 0, 0, None, False, "no-compilations"),
            ("budget not allowed skips", "refs/heads/main", "{}", "", False, 0, 0, 100, None, False, "budget-not-allowed"),
            ("PR ref skips upload", "refs/pull/77/merge", '{"linux-gcc-debug": 500000000}', "", False, 0, 0, 100, None, False, "non-main-ref"),
        ]
        for desc, ref, allow_json, matched_key, exact_hit, direct, pre, misses, age_days, exp_save, exp_reason in cases:
            with self.subTest(desc=desc), tempfile.TemporaryDirectory() as td:
                tmp = Path(td)
                ccache_dir = tmp / ".ccache"
                self._populate_dir(ccache_dir, keep_bytes=4096, stale_bytes=8192)
                fake_bin, _ = self._make_fake_ccache_stats(
                    tmp, direct=direct, preprocessed=pre, misses=misses, delete_stale_on_evict=True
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
                self.assertEqual((dec.should_save, dec.reason), (exp_save, exp_reason), desc)
                self.assertEqual((dec.pre_prune_bytes, dec.post_prune_bytes), (12288, 4096), desc)
                if TAR_BIN and ZSTD_BIN:
                    self.assertGreater(dec.post_prune_zstd_bytes, 0, desc)

    def test_human_stats_fallback_and_stats_unavailable_safe_side(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            ccache_dir = tmp / ".ccache"
            self._populate_dir(ccache_dir)
            fake_fallback, _ = self._make_fake_ccache_stats(tmp, direct=688, preprocessed=0, misses=37, fail_print_stats=True)
            dec = policy.prune_and_decide(
                preset="linux-gcc-debug", ccache_dir=ccache_dir, ref="refs/heads/main",
                allow_json='{"linux-gcc-debug": 500000000}', matched_key="ccache-old",
                build_start_epoch=1000, now_epoch=1200, ccache_bin=str(fake_fallback),
            )
            self.assertEqual((dec.should_save, dec.reason, dec.hits, dec.misses), (True, "miss-threshold", 688, 37))

        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            ccache_dir = tmp / ".ccache"
            self._populate_dir(ccache_dir)
            fake_broken, _ = self._make_fake_ccache_stats(
                tmp, direct=0, preprocessed=0, misses=0, fail_print_stats=True, fail_human_stats=True
            )
            stderr_buf = io.StringIO()
            with contextlib.redirect_stderr(stderr_buf):
                dec2 = policy.prune_and_decide(
                    preset="linux-gcc-debug", ccache_dir=ccache_dir, ref="refs/heads/main",
                    allow_json='{"linux-gcc-debug": 500000000}', matched_key="",
                    build_start_epoch=1000, now_epoch=1200, ccache_bin=str(fake_broken),
                )
            self.assertEqual((dec2.should_save, dec2.reason), (False, "stats-unavailable"))
            self.assertIn("warning", stderr_buf.getvalue().lower())

    def test_size_cap_exceeded_with_and_without_zstd_and_unsupported_evict(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            ccache_dir = tmp / ".ccache"
            self._populate_dir(ccache_dir, keep_bytes=32_768, stale_bytes=0)
            fake_bin, log_file = self._make_fake_ccache_stats(tmp, direct=0, preprocessed=0, misses=50, fail_evict=True)

            stderr_buf = io.StringIO()
            with contextlib.redirect_stderr(stderr_buf):
                dec = policy.prune_and_decide(
                    preset="windows-mingw-release", ccache_dir=ccache_dir, ref="refs/heads/main",
                    allow_json='{"windows-mingw-release": 10000}', matched_key="",
                    build_start_epoch=1000, now_epoch=1200, ccache_bin=str(fake_bin), zstd_bin="",
                )
            self.assertEqual((dec.should_save, dec.reason, dec.evict_age, dec.post_prune_zstd_bytes), (False, "size-cap-exceeded", "unsupported", -1))
            calls = [json.loads(line) for line in log_file.read_text(encoding="utf-8").splitlines()]
            self.assertIn(["-c"], calls)
            self.assertIn("exceeds", stderr_buf.getvalue())

    def test_cli_stdlib_isolated_outputs_and_step_summary_on_skip(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            ccache_dir = tmp / ".ccache"
            self._populate_dir(ccache_dir, keep_bytes=4096, stale_bytes=4096)
            fake_bin, _ = self._make_fake_ccache_stats(tmp, direct=720, preprocessed=0, misses=5, delete_stale_on_evict=True)
            gh_out, gh_sum = tmp / "github_output.txt", tmp / "step_summary.md"
            proc = subprocess.run(
                [
                    sys.executable, "-S", str(SCRIPT), "prune-and-decide",
                    "--preset", "linux-gcc-debug", "--ccache-dir", str(ccache_dir),
                    "--ref", "refs/pull/123/merge", "--allow-json", "{}",
                    "--matched-key", "ccache-old", "--exact-hit", "false",
                    "--build-start-epoch", "1000", "--ccache-bin", str(fake_bin),
                    "--github-output", str(gh_out), "--step-summary", str(gh_sum),
                ],
                capture_output=True, text=True, encoding="utf-8",
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertIn("should_save=false", proc.stdout)
            outputs = dict(line.split("=", 1) for line in gh_out.read_text(encoding="utf-8").splitlines() if "=" in line)
            self.assertEqual((outputs["should_save"], outputs["reason"], outputs["pre_prune_bytes"], outputs["post_prune_bytes"]), ("false", "non-main-ref", "8192", "4096"))
            self.assertIn("non-main-ref", gh_sum.read_text(encoding="utf-8"))

    def test_check_dir_budget_rejects_oversized_msys2_381mb_and_520mb(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            msys_dir = tmp / "msys64"
            msys_dir.mkdir()
            (msys_dir / "payload.bin").write_bytes(os.urandom(8192))

            # 381 MB compressed archive against 380 MB cap -> rejected; 520 MB against 390 MB cap -> rejected!
            for label, zstd_sz, cap_sz in (
                ("msys2-381mb-over-380mb", 381_000_000, 380_000_000),
                ("msys2-520mb-over-390mb", 520_000_000, 390_000_000),
            ):
                with (
                    self.subTest(label=label),
                    mock.patch.object(policy, "dir_size_bytes", return_value=zstd_sz * 2),
                    mock.patch.object(policy, "measure_zstd_tar_bytes", return_value=zstd_sz),
                    contextlib.redirect_stderr(io.StringIO()) as err,
                ):
                    dec = policy.check_dir_budget(label="msys2-release", target_dir=msys_dir, max_bytes=cap_sz)
                self.assertEqual((dec.should_save, dec.reason, dec.effective_bytes), (False, "size-cap-exceeded", zstd_sz))
                self.assertIn("exceeds", err.getvalue())

            # Within budget via CLI (`python -S scripts/ci_cache_policy.py check-dir-budget`)
            gh_out, gh_sum = tmp / "dir_out.txt", tmp / "dir_sum.md"
            proc_ok = subprocess.run(
                [
                    sys.executable, "-S", str(SCRIPT), "check-dir-budget",
                    "--label", "msys2-release", "--dir", str(msys_dir),
                    "--max-bytes", "390000000",
                    "--github-output", str(gh_out), "--step-summary", str(gh_sum),
                ],
                capture_output=True, text=True, encoding="utf-8",
            )
            self.assertEqual(proc_ok.returncode, 0, proc_ok.stderr)
            out_map = dict(line.split("=", 1) for line in gh_out.read_text(encoding="utf-8").splitlines() if "=" in line)
            self.assertEqual((out_map["should_save"], out_map["reason"]), ("true", "within-budget"))
            self.assertIn("msys2-release", gh_sum.read_text(encoding="utf-8"))

            # Zero cap denies without reading directory
            dec_zero = policy.check_dir_budget(label="msys2-control", target_dir=msys_dir, max_bytes=0)
            self.assertEqual((dec_zero.should_save, dec_zero.reason), (False, "budget-not-allowed"))

            # Raw-size fallback (--no-measure-zstd / missing zstd -> zstd_bytes == -1):
            # (a) exact boundary raw_bytes == max_bytes -> should_save=True
            dec_exact = policy.check_dir_budget(
                label="msys2-release", target_dir=msys_dir, max_bytes=8192, measure_zstd=False
            )
            self.assertEqual(
                (dec_exact.should_save, dec_exact.reason, dec_exact.raw_bytes, dec_exact.zstd_bytes, dec_exact.effective_bytes),
                (True, "within-budget", 8192, -1, 8192),
            )
            # (b) raw_bytes == max_bytes + 1 -> should_save=False (size-cap-exceeded)
            with contextlib.redirect_stderr(io.StringIO()) as err_plus1:
                dec_plus1 = policy.check_dir_budget(
                    label="msys2-release", target_dir=msys_dir, max_bytes=8191, measure_zstd=False
                )
            self.assertEqual(
                (dec_plus1.should_save, dec_plus1.reason, dec_plus1.raw_bytes, dec_plus1.zstd_bytes, dec_plus1.effective_bytes),
                (False, "size-cap-exceeded", 8192, -1, 8192),
            )
            self.assertIn("exceeds", err_plus1.getvalue())

            # (c) Large raw overflow (520 MB sparse file vs 390 MB cap) via CLI --no-measure-zstd
            sparse_dir = tmp / "msys64_sparse"
            sparse_dir.mkdir()
            with (sparse_dir / "big.img").open("wb") as fh:
                fh.truncate(520_000_000)
            gh_raw_out = tmp / "dir_raw_out.txt"
            proc_raw = subprocess.run(
                [
                    sys.executable, "-S", str(SCRIPT), "check-dir-budget",
                    "--label", "msys2-control", "--dir", str(sparse_dir),
                    "--max-bytes", "390000000", "--no-measure-zstd",
                    "--github-output", str(gh_raw_out),
                ],
                capture_output=True, text=True, encoding="utf-8",
            )
            self.assertEqual(proc_raw.returncode, 0, proc_raw.stderr)
            raw_out = dict(line.split("=", 1) for line in gh_raw_out.read_text(encoding="utf-8").splitlines() if "=" in line)
            self.assertEqual(
                (raw_out["should_save"], raw_out["reason"], raw_out["raw_bytes"], raw_out["zstd_bytes"], raw_out["effective_bytes"]),
                ("false", "size-cap-exceeded", "520000000", "-1", "520000000"),
            )


@unittest.skipIf(CCACHE_BIN is None or C_COMPILER is None, "real ccache and a C compiler are required")
class RealCcacheLifecycleTests(unittest.TestCase):
    def _compile(self, src: Path, obj: Path, env: dict[str, str]) -> None:
        assert CCACHE_BIN is not None and C_COMPILER is not None
        proc = subprocess.run([CCACHE_BIN, C_COMPILER, "-c", str(src), "-o", str(obj)], env=env, capture_output=True, text=True)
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

    @staticmethod
    def _ccache_entry_files(ccache_dir: Path) -> list[Path]:
        """Return cache entry files (manifest + result) across ccache 4.9/4.12/4.13+ layouts."""
        entries: list[Path] = []
        for path in ccache_dir.rglob("*"):
            if not path.is_file():
                continue
            rel_parts = path.relative_to(ccache_dir).parts
            name = path.name
            if (
                name in ("stats", "CACHEDIR.TAG", "ccache.conf")
                or name.endswith(".lock")
                or name.startswith("tmp.")
                or "tmp" in rel_parts[:-1]
            ):
                continue
            entries.append(path)
        return entries

    def _restore_ccache_copy(self, src_dir: Path, dst_parent: Path) -> Path:
        """Restore a pruned ccache directory into a fresh parent via tar (preserving mtimes) or copytree."""
        dst_parent.mkdir(parents=True, exist_ok=True)
        restored = dst_parent / src_dir.name
        if TAR_BIN:
            resolved_src = src_dir.resolve()
            p_pack: subprocess.Popen[bytes] | None = None
            p_unpack: subprocess.Popen[bytes] | None = None
            try:
                p_pack = subprocess.Popen(
                    [TAR_BIN, "-cf", "-", resolved_src.name],
                    cwd=str(resolved_src.parent),
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                    stdin=subprocess.DEVNULL,
                )
                p_unpack = subprocess.Popen(
                    [TAR_BIN, "-xf", "-"],
                    cwd=str(dst_parent.resolve()),
                    stdin=p_pack.stdout,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.PIPE,
                )
                if p_pack.stdout is not None:
                    p_pack.stdout.close()
                out_u, err_u = p_unpack.communicate()
                err_p = p_pack.stderr.read() if p_pack.stderr is not None else b""
                rc_p = p_pack.wait()
                self.assertEqual(rc_p, 0, f"tar pack failed: {err_p.decode('utf-8', errors='replace')}")
                self.assertEqual(
                    p_unpack.returncode,
                    0,
                    f"tar unpack failed: {out_u.decode('utf-8', errors='replace')} {err_u.decode('utf-8', errors='replace')}",
                )
            finally:
                for proc in (p_unpack, p_pack):
                    if proc is None:
                        continue
                    for pipe in (proc.stdin, proc.stdout, proc.stderr):
                        if pipe is not None:
                            try:
                                pipe.close()
                            except OSError:
                                pass
                    if proc.poll() is None:
                        proc.kill()
                        proc.wait(timeout=5)
            return restored
        shutil.copytree(src_dir, restored)
        return restored

    def test_direct_hit_refreshes_result_and_manifest_and_survives_prune(self) -> None:
        assert CCACHE_BIN is not None
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            ccache_dir = tmp / ".ccache"
            env = {**os.environ, "CCACHE_DIR": str(ccache_dir)}
            keep_c, stale_c = tmp / "keep.c", tmp / "stale.c"
            keep_c.write_text("int keep_val(void) { return 41; }\n", encoding="utf-8")
            stale_c.write_text("int stale_val(void) { return 42; }\n", encoding="utf-8")

            self._compile(keep_c, tmp / "keep.o", env)
            self._compile(stale_c, tmp / "stale.o", env)
            before_entries = self._ccache_entry_files(ccache_dir)
            self.assertGreaterEqual(len(before_entries), 4, f"expected >= 4 cache entries, got {before_entries}")
            old_ts = self._backdate_ccache(ccache_dir, seconds_ago=3600)

            self._zero_stats(env)
            build_start = int(time.time())
            self._compile(keep_c, tmp / "keep.o", env)
            stats_before = policy.read_ccache_stats(CCACHE_BIN, env=env)
            assert stats_before is not None
            self.assertEqual((stats_before.direct_hits, stats_before.misses), (1, 0))

            stderr_buf = io.StringIO()
            with contextlib.redirect_stderr(stderr_buf):
                dec = policy.prune_and_decide(
                    preset="linux-gcc-debug", ccache_dir=ccache_dir, ref="refs/heads/main",
                    allow_json='{"linux-gcc-debug": 500000000}', matched_key="ccache-old",
                    build_start_epoch=build_start, ccache_bin=CCACHE_BIN, env=env,
                )
            self.assertEqual((dec.should_save, dec.reason), (False, "below-threshold"))

            after_entries = self._ccache_entry_files(ccache_dir)
            refreshed = [p for p in after_entries if p.stat().st_mtime > old_ts + 60]

            # Restore pruned cache into a fresh directory (tar if available, else copytree) and prove
            # both manifest + result survival via observable direct-hit and preprocessed-hit behavior.
            restored_dir = self._restore_ccache_copy(ccache_dir, tmp / "restored")
            env_restored = {**os.environ, "CCACHE_DIR": str(restored_dir)}

            # 1. Identical rebuild of keep.c -> direct hit (proves manifest + result both survived & restored).
            self._zero_stats(env_restored)
            self._compile(keep_c, tmp / "keep.o", env_restored)
            s_keep = policy.read_ccache_stats(CCACHE_BIN, env=env_restored)
            assert s_keep is not None
            self.assertEqual((s_keep.direct_hits, s_keep.preprocessed_hits, s_keep.misses), (1, 0, 0))

            # 2. Same-line comment append on keep.c -> direct miss, preprocessed hit (proves result survived independently).
            keep_c.write_text("int keep_val(void) { return 41; } /* same-line comment */\n", encoding="utf-8")
            self._zero_stats(env_restored)
            self._compile(keep_c, tmp / "keep.o", env_restored)
            s_pre = policy.read_ccache_stats(CCACHE_BIN, env=env_restored)
            assert s_pre is not None
            self.assertEqual((s_pre.direct_hits, s_pre.preprocessed_hits, s_pre.misses), (0, 1, 0))

            # 3. stale.c evicted when --evict-older-than is supported, preserved on older ccache fallback.
            self._zero_stats(env_restored)
            self._compile(stale_c, tmp / "stale.o", env_restored)
            s_stale = policy.read_ccache_stats(CCACHE_BIN, env=env_restored)
            assert s_stale is not None

            if CCACHE_SUPPORTS_EVICT:
                self.assertLess(len(after_entries), len(before_entries), f"expected pruning: before={before_entries}, after={after_entries}")
                self.assertGreaterEqual(len(refreshed), 2, f"expected >= 2 refreshed entries (manifest + result), got {refreshed}")
                self.assertGreater(dec.pre_prune_bytes, dec.post_prune_bytes)
                self.assertEqual((s_stale.hits, s_stale.misses), (0, 1))
            else:
                # Non-blocking fallback on older ccache without --evict-older-than: preserves existing entries.
                self.assertEqual(dec.evict_age, "unsupported")
                self.assertIn("--evict-older-than", stderr_buf.getvalue())
                self.assertEqual((s_stale.hits, s_stale.misses), (1, 0))

    def test_preprocessed_hit_refreshes_entry_and_survives_prune(self) -> None:
        assert CCACHE_BIN is not None
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            ccache_dir = tmp / ".ccache"
            env = {**os.environ, "CCACHE_DIR": str(ccache_dir)}
            hdr, src, old_c = tmp / "p.h", tmp / "p.c", tmp / "old.c"
            hdr.write_text("#define P_VAL 7\n", encoding="utf-8")
            src.write_text('#include "p.h"\nint p_fn(void) { return P_VAL; }\n', encoding="utf-8")
            old_c.write_text("int old_fn(void) { return 9; }\n", encoding="utf-8")

            self._compile(src, tmp / "p.o", env)
            self._compile(old_c, tmp / "old.o", env)
            self._backdate_ccache(ccache_dir, seconds_ago=3600)

            hdr.write_text("/* comment-only edit */\n#define P_VAL 7\n", encoding="utf-8")
            self._zero_stats(env)
            build_start = int(time.time())
            self._compile(src, tmp / "p.o", env)
            stats = policy.read_ccache_stats(CCACHE_BIN, env=env)
            assert stats is not None
            self.assertEqual((stats.direct_hits, stats.preprocessed_hits, stats.misses), (0, 1, 0))

            stderr_buf = io.StringIO()
            with contextlib.redirect_stderr(stderr_buf):
                dec = policy.prune_and_decide(
                    preset="linux-gcc-debug", ccache_dir=ccache_dir, ref="refs/heads/main",
                    allow_json="{}", matched_key="ccache-old",
                    build_start_epoch=build_start, ccache_bin=CCACHE_BIN, env=env,
                )

            self._zero_stats(env)
            self._compile(src, tmp / "p.o", env)
            s_p = policy.read_ccache_stats(CCACHE_BIN, env=env)
            assert s_p is not None
            self.assertEqual((s_p.hits, s_p.misses), (1, 0))

            self._zero_stats(env)
            self._compile(old_c, tmp / "old.o", env)
            s_old = policy.read_ccache_stats(CCACHE_BIN, env=env)
            assert s_old is not None
            if CCACHE_SUPPORTS_EVICT:
                self.assertEqual((s_old.hits, s_old.misses), (0, 1))
            else:
                self.assertEqual(dec.evict_age, "unsupported")
                self.assertEqual((s_old.hits, s_old.misses), (1, 0))

    def test_full_build_prune_restore_small_change_and_revert_lifecycle(self) -> None:
        assert CCACHE_BIN is not None
        with tempfile.TemporaryDirectory() as td:
            tmp = Path(td)
            ccache_b1 = tmp / "ccache_run1"
            env_b1 = {**os.environ, "CCACHE_DIR": str(ccache_b1)}
            keep1, keep2, obsolete = tmp / "keep1.c", tmp / "keep2.c", tmp / "obsolete.c"
            keep1.write_text("int keep1(void) { return 1; }\n", encoding="utf-8")
            keep2.write_text("int keep2(void) { return 2; }\n", encoding="utf-8")
            obsolete.write_text("int obsolete(void) { return 99; }\n", encoding="utf-8")

            self._compile(keep1, tmp / "keep1.o", env_b1)
            self._compile(keep2, tmp / "keep2.o", env_b1)
            self._compile(obsolete, tmp / "obsolete.o", env_b1)
            self._backdate_ccache(ccache_b1, seconds_ago=3600)

            keep2.write_text("int keep2(void) { return 20; }\n", encoding="utf-8")
            self._zero_stats(env_b1)
            b2_start = int(time.time())
            self._compile(keep1, tmp / "keep1.o", env_b1)
            self._compile(keep2, tmp / "keep2.o", env_b1)

            stderr_buf = io.StringIO()
            with contextlib.redirect_stderr(stderr_buf):
                dec_b2 = policy.prune_and_decide(
                    preset="linux-gcc-debug", ccache_dir=ccache_b1, ref="refs/heads/main",
                    allow_json='{"linux-gcc-debug": 500000000}', matched_key="ccache-old",
                    build_start_epoch=b2_start, min_misses=1, ccache_bin=CCACHE_BIN, env=env_b1,
                )
            self.assertEqual((dec_b2.should_save, dec_b2.reason), (True, "miss-threshold"))
            self.assertGreater(dec_b2.post_prune_bytes, 0)
            if CCACHE_SUPPORTS_EVICT:
                self.assertGreater(dec_b2.pre_prune_bytes, dec_b2.post_prune_bytes)
            else:
                self.assertEqual(dec_b2.evict_age, "unsupported")
            if TAR_BIN and ZSTD_BIN:
                self.assertGreater(dec_b2.post_prune_zstd_bytes, 0)

            saved_snapshot = tmp / "saved_snapshot"
            shutil.copytree(ccache_b1, saved_snapshot)

            # Run 3: identical Build 2 sources on fresh restore -> 100% hit.
            restored_r3 = tmp / "ccache_run3"
            shutil.copytree(saved_snapshot, restored_r3)
            env_r3 = {**os.environ, "CCACHE_DIR": str(restored_r3)}
            self._zero_stats(env_r3)
            self._compile(keep1, tmp / "keep1.o", env_r3)
            self._compile(keep2, tmp / "keep2.o", env_r3)
            s_r3 = policy.read_ccache_stats(CCACHE_BIN, env=env_r3)
            assert s_r3 is not None
            self.assertEqual((s_r3.hits, s_r3.misses), (2, 0))

            # Run 4: small change -> below threshold, skips save while still measuring sizes.
            restored_r4 = tmp / "ccache_run4"
            shutil.copytree(saved_snapshot, restored_r4)
            env_r4 = {**os.environ, "CCACHE_DIR": str(restored_r4)}
            keep1.write_text("int keep1(void) { return 101; }\n", encoding="utf-8")
            self._zero_stats(env_r4)
            r4_start = int(time.time())
            self._compile(keep1, tmp / "keep1.o", env_r4)
            self._compile(keep2, tmp / "keep2.o", env_r4)
            with contextlib.redirect_stderr(io.StringIO()):
                dec_r4 = policy.prune_and_decide(
                    preset="linux-gcc-debug", ccache_dir=restored_r4, ref="refs/heads/main",
                    allow_json='{"linux-gcc-debug": 500000000}', matched_key="ccache-b2",
                    build_start_epoch=r4_start, ccache_bin=CCACHE_BIN, env=env_r4,
                )
            self.assertEqual((dec_r4.should_save, dec_r4.reason, dec_r4.hits, dec_r4.misses), (False, "below-threshold", 1, 1))
            self.assertGreater(dec_r4.pre_prune_bytes, 0)
            self.assertGreater(dec_r4.post_prune_bytes, 0)

            # Run 5: revert keep1 on fresh restore from saved Build 2 snapshot -> 100% hit.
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
            keep_c, unbuilt_c = tmp / "keep.c", tmp / "unbuilt.c"
            keep_c.write_text("int keep_f(void) { return 1; }\n", encoding="utf-8")
            unbuilt_c.write_text("int unbuilt_f(void) { return 2; }\n", encoding="utf-8")

            self._compile(keep_c, tmp / "keep.o", env)
            self._compile(unbuilt_c, tmp / "unbuilt.o", env)
            self._backdate_ccache(ccache_dir, seconds_ago=3600)

            self._zero_stats(env)
            build_start = int(time.time())
            self._compile(keep_c, tmp / "keep.o", env)
            dec = policy.prune_and_decide(
                preset="linux-gcc-debug", ccache_dir=ccache_dir, ref="refs/heads/main",
                allow_json='{"linux-gcc-debug": 500000000}', matched_key="",
                build_start_epoch=build_start, ctest_filter="^launch\\.", ccache_bin=CCACHE_BIN, env=env,
            )
            self.assertEqual((dec.should_save, dec.reason, dec.evict_age), (False, "filtered-build", "none"))
            self.assertEqual(dec.pre_prune_bytes, dec.post_prune_bytes)

            self._zero_stats(env)
            self._compile(unbuilt_c, tmp / "unbuilt.o", env)
            s_unbuilt = policy.read_ccache_stats(CCACHE_BIN, env=env)
            assert s_unbuilt is not None
            self.assertEqual((s_unbuilt.hits, s_unbuilt.misses), (1, 0))


if __name__ == "__main__":
    unittest.main()
