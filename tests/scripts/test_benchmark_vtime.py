# SPDX-License-Identifier: MIT
"""Unit tests for scripts/benchmark-vtime.py (Python 3.11+ standard library only).

Covers:
  - compile_commands.json flag extraction (last-flag-wins -O2 -O0, ccache wrapper, sanitizers,
    CMakeCache.txt fallback, missing metadata -> unavailable/null, Release mismatch warning)
  - up-front alignment validation for --warmup-ms / --measure-ms (exit 2 on non-multiples)
  - timestamped CAN TX/RX causal trace verification over {tx_ms < W + M, rx_ms <= W + M},
    including Case C rx_ms == W + M boundary and fault-injected failures (off-by-1 rx_ms,
    missing frame at rx_ms == W + M, TX at tx_ms >= W + M, duplicate/dropped/corrupted payload,
    wrong window_steps, non-zero CAN drop counter, cross-iteration SHA-256 mismatch)
  - steady-state boundary guards (paused_ms > 0 / paced_steps > 0 rejected, warmup_iterations
    excluded from summary medians)
  - cross-platform process CPU collection (direct POSIX os.wait4 without prior Popen.wait,
    Darwin ru_maxrss // 1024 conversion, mocked Windows os.name == "nt" -> unavailable + null)
  - optional Issue 1 --control-metrics integration (auto supported/unsupported, on/off, all
    unavailable_reason enum values including stopped_before_setup, counter invariant checks)
"""

from __future__ import annotations

import copy
import importlib.util
import json
import os
import shutil
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path, PureWindowsPath
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
SCRIPT_PATH = ROOT / "scripts" / "benchmark-vtime.py"

if str(SCRIPT_PATH.parent) not in sys.path:
    sys.path.insert(0, str(SCRIPT_PATH.parent))

from _benchmark_vtime import cases as bv_cases  # noqa: E402
from _benchmark_vtime import compile_flags as bv_flags  # noqa: E402
from _benchmark_vtime import provenance as bv_prov  # noqa: E402
from _benchmark_vtime import report as bv_report  # noqa: E402
from _benchmark_vtime import runner as bv_runner  # noqa: E402
from _benchmark_vtime import verification as bv_verify  # noqa: E402


def _load_cli_module():
    spec = importlib.util.spec_from_file_location("benchmark_vtime_cli", SCRIPT_PATH)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules["benchmark_vtime_cli"] = mod
    spec.loader.exec_module(mod)
    return mod


BV_CLI = _load_cli_module()


def _make_payload_hex(ecu_id: int, frame_idx: int, seq: int, word: int = 0x11223344) -> str:
    b = bytes([
        ecu_id & 0xFF,
        frame_idx & 0xFF,
        seq & 0xFF,
        (seq >> 8) & 0xFF,
        word & 0xFF,
        (word >> 8) & 0xFF,
        (word >> 16) & 0xFF,
        (word >> 24) & 0xFF,
    ])
    return b.hex()


def _synthesize_valid_traces(
    case: bv_cases.CaseSpec,
    warmup_ms: int,
    measure_ms: int,
) -> tuple[dict[str, dict], dict[str, list]]:
    """Build exact valid ECU summaries and causal TX/RX traces for a case over {tx < W+M, rx <= W+M}."""
    measure_end_ms = warmup_ms + measure_ms
    tx_by_ecu: dict[str, list] = {}
    for ecu in case.ecus:
        tx_list = []
        seq = 0
        t = ecu.can_offset_ms
        while t < measure_end_ms:
            for f_idx in range(ecu.can_frames):
                tx_list.append(
                    bv_cases.TraceEvent(
                        direction="T",
                        tx_ms=t,
                        rx_ms=None,
                        can_id=bv_cases.CAN_BASE_ID + ecu.ecu_id,
                        seq=seq & 0xFFFF,
                        payload_hex=_make_payload_hex(ecu.ecu_id, f_idx, seq & 0xFFFF, word=0xABC000 + t),
                    )
                )
                seq += 1
            t += ecu.can_period_ms
        tx_by_ecu[ecu.name] = tx_list

    summaries: dict[str, dict] = {}
    traces: dict[str, list] = {}
    for ecu in case.ecus:
        rx_list = []
        for sender in case.ecus:
            if sender.name == ecu.name:
                continue
            for tx_ev in tx_by_ecu[sender.name]:
                rx_ms = ((tx_ev.tx_ms // ecu.step_ms) + 1) * ecu.step_ms
                rx_list.append(
                    bv_cases.TraceEvent(
                        direction="R",
                        tx_ms=tx_ev.tx_ms,
                        rx_ms=rx_ms,
                        can_id=tx_ev.can_id,
                        seq=tx_ev.seq,
                        payload_hex=tx_ev.payload_hex,
                    )
                )
        rx_list.sort(
            key=lambda ev: (ev.rx_ms, ev.tx_ms, ev.can_id, bv_verify._payload_u64_le(ev.payload_hex, ecu.name))
        )
        traces[ecu.name] = [*tx_by_ecu[ecu.name], *rx_list]
        summaries[ecu.name] = {
            "name": ecu.name,
            "configured_sample_period_ms": ecu.sample_ms,
            "effective_sample_period_ms": ecu.sample_ms,
            "sample_every_step_active": False,
            "saw_window_start": True,
            "saw_window_end": True,
            "window_start_step_ms": warmup_ms,
            "window_end_step_ms": measure_end_ms,
            "steady_start_ns": 1_000_000_000,
            "steady_end_ns": 1_025_000_000,
            "window_steps": measure_ms // ecu.step_ms,
            "tx_in_window": sum(1 for ev in tx_by_ecu[ecu.name] if warmup_ms <= ev.tx_ms < measure_end_ms),
            "rx_in_window": sum(1 for ev in rx_list if warmup_ms <= ev.tx_ms < measure_end_ms),
            "tx_total": len(tx_by_ecu[ecu.name]),
            "rx_total": len(rx_list),
            "sub_ms_rx_timestamps": 0,
            "state_digest_hex": f"{ecu.ecu_id + 1:016x}",
            "can_stats": {
                "frames_received": len(rx_list),
                "receive_overflows": 0,
                "frames_sent": len(tx_by_ecu[ecu.name]),
                "sends_rejected": 0,
                "frames_dropped": 0,
                "port_receive_overflows": 0,
            },
            "cpu": {"status": "available", "reason": None, "user_ms": 5.0, "sys_ms": 1.0, "total_ms": 6.0},
        }
    return summaries, traces


class TestBuildFlagExtraction(unittest.TestCase):
    def test_compile_commands_last_flag_wins_and_ccache_wrapper(self):
        with tempfile.TemporaryDirectory() as tmp:
            bdir = Path(tmp)
            cc = [
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/launch/main.cpp",
                    "command": "ccache /usr/bin/g++ -O2 -O0 -DNDEBUG -fsanitize=thread -g1 -c tools/launch/main.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/libs/core/src/participant_runtime.cpp",
                    "command": "/usr/bin/g++ -O3 -DNDEBUG -c libs/core/src/participant_runtime.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/bench_ecu/main.cpp",
                    "command": "/usr/bin/g++ -O3 -DNDEBUG -c tools/bench_ecu/main.cpp",
                },
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc), encoding="utf-8")
            (bdir / "CMakeCache.txt").write_text("CMAKE_BUILD_TYPE:STRING=Release\n", encoding="utf-8")

            with mock.patch.object(bv_flags, "_compiler_banner", return_value="g++ (GCC) 14.2.0"):
                build_info, _ = bv_prov.extract_build_provenance(bdir, {"ndebug": True}, is_windows=False)

            self.assertEqual(build_info["flags_source"], "compile_commands.json")
            launch = build_info["targets"]["vehicle_sil_launch"]
            self.assertEqual(launch["optimization_flags"], ["-O2", "-O0"])
            self.assertEqual(launch["effective_opt_level"], "-O0")
            self.assertEqual(launch["sanitizers"], ["-fsanitize=thread"])
            self.assertTrue(launch["ndebug"])
            self.assertIsNotNone(build_info["flags_warning"])
            self.assertIn("non-optimized", build_info["flags_warning"])
            self.assertIn("sanitizers", build_info["flags_warning"])

    def test_cmake_cache_fallback_when_compile_commands_missing(self):
        with tempfile.TemporaryDirectory() as tmp:
            bdir = Path(tmp)
            (bdir / "CMakeCache.txt").write_text(
                "CMAKE_BUILD_TYPE:STRING=Release\n"
                "CMAKE_CXX_COMPILER:FILEPATH=/usr/bin/g++\n"
                "CMAKE_CXX_FLAGS:STRING=\n"
                "CMAKE_CXX_FLAGS_RELEASE:STRING=-O3 -DNDEBUG\n"
                "VEHICLE_SIL_STATIC:BOOL=ON\n",
                encoding="utf-8",
            )
            with mock.patch.object(bv_flags, "_compiler_banner", return_value="g++ (GCC) 14.2.0"):
                build_info, cache = bv_prov.extract_build_provenance(bdir, {"ndebug": True}, is_windows=False)

            self.assertEqual(build_info["flags_source"], "cmake_cache")
            self.assertEqual(build_info["targets"]["vehicle_sil_bench_ecu"]["effective_opt_level"], "-O3")
            self.assertIsNone(build_info["flags_warning"])
            self.assertTrue(bv_prov._cache_bool(cache, "VEHICLE_SIL_STATIC"))

    def test_unavailable_when_no_build_metadata(self):
        with tempfile.TemporaryDirectory() as tmp:
            bdir = Path(tmp)
            build_info, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=False)
            self.assertEqual(build_info["flags_source"], "unavailable")
            for target in build_info["targets"].values():
                self.assertIsNone(target["optimization_flags"])
                self.assertIsNone(target["effective_opt_level"])
                self.assertIsNone(target["sanitizers"])
                self.assertIsNone(target["ndebug"])

    def test_windows_quoted_tokens_response_files_msvc_and_sanitizers(self):
        with tempfile.TemporaryDirectory() as tmp:
            bdir = Path(tmp)
            (bdir / "flags.rsp").write_text('"-O3" "-DNDEBUG=1" -fsanitize=address,undefined -fno-sanitize=undefined\n', encoding="utf-8")
            cc = [
                {
                    "directory": tmp,
                    "file": f"{tmp}\\tools\\launch\\main.cpp",
                    "command": '"C:\\msys64\\ucrt64\\bin\\ccache.exe" "C:\\msys64\\ucrt64\\bin\\g++.exe" @flags.rsp -c main.cpp',
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}\\libs\\core\\src\\participant_runtime.cpp",
                    "command": '"C:\\Program Files\\MSVC\\cl.exe" /Od /Oi /Ot /Oy /Og /fsanitize=address /DNDEBUG=1 -c participant_runtime.cpp',
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}\\tools\\bench_ecu\\main.cpp",
                    "command": '"C:\\msys64\\ucrt64\\bin\\g++.exe" -O3 -fsanitize=thread -fno-sanitize=all -DNDEBUG -c main.cpp',
                },
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc), encoding="utf-8")

            seen_compilers: list[str] = []

            def fake_banner(path, _cache):
                seen_compilers.append(path)
                return f"banner:{path}"

            with mock.patch.object(bv_flags, "_compiler_banner", side_effect=fake_banner):
                build_info, _ = bv_prov.extract_build_provenance(
                    bdir,
                    {"compiler_id": "GNU", "ndebug": True, "optimize_macro": 1, "sanitizers": []},
                    is_windows=True,
                )

            self.assertEqual(build_info["flags_source"], "compile_commands.json")
            # Quotes must be stripped and ccache.exe wrapper skipped!
            self.assertEqual(seen_compilers[0], r"C:\msys64\ucrt64\bin\g++.exe")
            launch = build_info["targets"]["vehicle_sil_launch"]
            self.assertEqual(launch["effective_opt_level"], "-O3")
            self.assertTrue(launch["ndebug"])
            self.assertEqual(launch["sanitizers"], ["-fsanitize=address"])

            # /Oi, /Ot, /Oy, /Og must NOT override primary /Od!
            core = build_info["targets"]["vehicle_sil_core"]
            self.assertEqual(core["effective_opt_level"], "/Od")
            self.assertEqual(core["sanitizers"], ["/fsanitize=address"])
            self.assertTrue(core["ndebug"])

            # -fno-sanitize=all clears thread sanitizer.
            bench = build_info["targets"]["vehicle_sil_bench_ecu"]
            self.assertEqual(bench["sanitizers"], [])

    def test_multi_config_cache_is_unavailable_and_mismatches_warn(self):
        with tempfile.TemporaryDirectory() as tmp:
            bdir = Path(tmp)
            # Multi-config generator without CMAKE_BUILD_TYPE must stay unavailable.
            (bdir / "CMakeCache.txt").write_text(
                "CMAKE_CONFIGURATION_TYPES:STRING=Debug;Release\nCMAKE_BUILD_TYPE:STRING=\n",
                encoding="utf-8",
            )
            build_info, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=True)
            self.assertEqual(build_info["flags_source"], "unavailable")

            # Partial compile_commands.json + bench_ecu_build_info conflict + external binary override.
            cc = [
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/bench_ecu/main.cpp",
                    "command": "/usr/bin/g++ -O3 -DNDEBUG -c tools/bench_ecu/main.cpp",
                }
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc), encoding="utf-8")
            outside = Path(tmp).parent / "outside_launcher"
            with mock.patch.object(bv_flags, "_compiler_banner", return_value="g++"):
                info2, _ = bv_prov.extract_build_provenance(
                    bdir,
                    {"compiler_id": "Clang", "ndebug": False, "optimize_macro": 0, "sanitizers": ["thread"]},
                    is_windows=False,
                    launcher_path=outside,
                    bench_ecu_path=bdir / "tools" / "bench_ecu" / "vehicle_sil_bench_ecu",
                )
            warn = info2["flags_warning"] or ""
            self.assertIn("missing target TU(s)", warn)
            self.assertIn("--launcher", warn)
            self.assertIn("optimize_macro=0", warn)
            self.assertIn("ndebug", warn)
            self.assertIn("sanitizers conflict", warn)

    def test_compile_commands_partial_ambiguity_leaves_null_and_warns_without_missing_tu(self):
        with tempfile.TemporaryDirectory() as tmp:
            bdir = Path(tmp)
            cc = [
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/launch/main.cpp",
                    "command": "/usr/bin/g++ -O3 -DNDEBUG -c tools/launch/main.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/launch/main.cpp",
                    "command": "/usr/bin/g++ -O0 -c tools/launch/main.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/libs/core/src/participant_runtime.cpp",
                    "command": "/usr/bin/g++ -O3 -DNDEBUG -c libs/core/src/participant_runtime.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/bench_ecu/main.cpp",
                    "command": "/usr/bin/g++ -O3 -DNDEBUG -c tools/bench_ecu/main.cpp",
                },
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc), encoding="utf-8")
            (bdir / "CMakeCache.txt").write_text("CMAKE_BUILD_TYPE:STRING=Release\n", encoding="utf-8")

            with mock.patch.object(bv_flags, "_compiler_banner", return_value="g++ (GCC) 14.2.0"):
                build_info, _ = bv_prov.extract_build_provenance(bdir, {"ndebug": True}, is_windows=False)

            self.assertEqual(build_info["flags_source"], "compile_commands.json")
            self.assertEqual(build_info["targets"]["vehicle_sil_launch"], bv_flags._empty_target_flags())
            self.assertEqual(build_info["targets"]["vehicle_sil_core"]["effective_opt_level"], "-O3")
            self.assertEqual(build_info["targets"]["vehicle_sil_bench_ecu"]["effective_opt_level"], "-O3")
            warn = build_info["flags_warning"] or ""
            self.assertIn("ambiguous compile_commands.json entries for vehicle_sil_launch", warn)
            self.assertNotIn("missing target TU(s)", warn)

            # Ambiguous target alongside a genuinely missing target: do not duplicate ambiguous target in missing list.
            cc_partial = [e for e in cc if "participant_runtime.cpp" not in e["file"]]
            (bdir / "compile_commands.json").write_text(json.dumps(cc_partial), encoding="utf-8")
            with mock.patch.object(bv_flags, "_compiler_banner", return_value="g++ (GCC) 14.2.0"):
                build_info2, _ = bv_prov.extract_build_provenance(bdir, {"ndebug": True}, is_windows=False)
            warn2 = build_info2["flags_warning"] or ""
            self.assertIn("ambiguous compile_commands.json entries for vehicle_sil_launch", warn2)
            self.assertIn("missing target TU(s) in compile_commands.json: vehicle_sil_core", warn2)
            self.assertNotIn("missing target TU(s) in compile_commands.json: vehicle_sil_launch", warn2)

    def test_compile_commands_all_targets_ambiguous_is_unavailable_no_cache_fallback_and_warns(self):
        with tempfile.TemporaryDirectory() as tmp:
            bdir = Path(tmp)
            cc = [
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/launch/main.cpp",
                    "command": "/usr/bin/g++ -O3 -DNDEBUG -c tools/launch/main.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/launch/main.cpp",
                    "command": "/usr/bin/g++ -O0 -c tools/launch/main.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/libs/core/src/participant_runtime.cpp",
                    "command": "/usr/bin/g++ -O3 -DNDEBUG -c libs/core/src/participant_runtime.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/libs/core/src/participant_runtime.cpp",
                    "command": "/usr/bin/g++ -O0 -c libs/core/src/participant_runtime.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/bench_ecu/main.cpp",
                    "command": "/usr/bin/g++ -O3 -DNDEBUG -c tools/bench_ecu/main.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/bench_ecu/main.cpp",
                    "command": "/usr/bin/g++ -O0 -c tools/bench_ecu/main.cpp",
                },
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc), encoding="utf-8")
            (bdir / "CMakeCache.txt").write_text(
                "CMAKE_BUILD_TYPE:STRING=Release\n"
                "CMAKE_CXX_COMPILER:FILEPATH=/usr/bin/g++\n"
                "CMAKE_CXX_FLAGS_RELEASE:STRING=-O3 -DNDEBUG\n",
                encoding="utf-8",
            )

            with mock.patch.object(bv_flags, "_compiler_banner", return_value="g++ (GCC) 14.2.0"):
                build_info, _ = bv_prov.extract_build_provenance(bdir, {"ndebug": True}, is_windows=False)

            self.assertEqual(build_info["flags_source"], "unavailable")
            for target_flags in build_info["targets"].values():
                self.assertEqual(target_flags, bv_flags._empty_target_flags())
            warn = build_info["flags_warning"] or ""
            self.assertIn("ambiguous compile_commands.json entries for", warn)
            self.assertIn("vehicle_sil_launch", warn)
            self.assertIn("vehicle_sil_core", warn)
            self.assertIn("vehicle_sil_bench_ecu", warn)

            # Single matched target with conflicting compilers (even if banner is None) -> unavailable, no cache fallback.
            cc_compiler_conflict = [
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/launch/main.cpp",
                    "command": "/usr/bin/g++ -O3 -DNDEBUG -c tools/launch/main.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/launch/main.cpp",
                    "command": "/usr/bin/clang++ -O3 -DNDEBUG -c tools/launch/main.cpp",
                },
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc_compiler_conflict), encoding="utf-8")
            with mock.patch.object(bv_flags, "_compiler_banner", return_value=None):
                build_info2, _ = bv_prov.extract_build_provenance(bdir, {"ndebug": True}, is_windows=False)
            self.assertEqual(build_info2["flags_source"], "unavailable")
            for target_flags in build_info2["targets"].values():
                self.assertEqual(target_flags, bv_flags._empty_target_flags())
            self.assertIn("ambiguous compile_commands.json entries for vehicle_sil_launch", build_info2["flags_warning"] or "")

            # Even when flags_source == "unavailable" due to all-targets ambiguity, external binary path
            # warnings and Release vs bench_ecu ndebug=False warnings must still be emitted alongside ambiguity.
            outside_launcher = Path(tmp).parent / "outside_launcher"
            outside_bench = Path(tmp).parent / "outside_bench_ecu"
            with mock.patch.object(bv_flags, "_compiler_banner", return_value=None):
                build_info3, _ = bv_prov.extract_build_provenance(
                    bdir,
                    {"ndebug": False},
                    is_windows=False,
                    launcher_path=outside_launcher,
                    bench_ecu_path=outside_bench,
                )
            self.assertEqual(build_info3["flags_source"], "unavailable")
            warn3 = build_info3["flags_warning"] or ""
            self.assertIn("ambiguous compile_commands.json entries for vehicle_sil_launch", warn3)
            self.assertIn("--launcher", warn3)
            self.assertIn("--bench-ecu", warn3)
            self.assertIn("compiled without NDEBUG", warn3)

    def test_compile_commands_identical_duplicates_accepted_without_warning(self):
        with tempfile.TemporaryDirectory() as tmp:
            bdir = Path(tmp)
            cc = [
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/launch/main.cpp",
                    "command": "/usr/bin/g++ -O3 -DNDEBUG -c tools/launch/main.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/launch/main.cpp",
                    "command": "/usr/bin/g++ -O3 -DNDEBUG -c tools/launch/main.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/libs/core/src/participant_runtime.cpp",
                    "command": "/usr/bin/g++ -O3 -DNDEBUG -c libs/core/src/participant_runtime.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/bench_ecu/main.cpp",
                    "command": "/usr/bin/g++ -O3 -DNDEBUG -c tools/bench_ecu/main.cpp",
                },
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc), encoding="utf-8")
            (bdir / "CMakeCache.txt").write_text("CMAKE_BUILD_TYPE:STRING=Release\n", encoding="utf-8")

            with mock.patch.object(bv_flags, "_compiler_banner", return_value="g++ (GCC) 14.2.0"):
                build_info, _ = bv_prov.extract_build_provenance(bdir, {"ndebug": True}, is_windows=False)

            self.assertEqual(build_info["flags_source"], "compile_commands.json")
            self.assertEqual(build_info["targets"]["vehicle_sil_launch"]["effective_opt_level"], "-O3")
            self.assertTrue(build_info["targets"]["vehicle_sil_launch"]["ndebug"])
            self.assertIsNone(build_info["flags_warning"])

    def test_unreadable_response_files_across_configs_are_unavailable_not_empty_flags(self):
        with tempfile.TemporaryDirectory() as tmp:
            bdir = Path(tmp)
            # Neither @debug.rsp nor @release.rsp exists at measurement time:
            # must NEVER parse as optimization_flags: [] or compare equal as valid flags.
            cc = [
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/launch/main.cpp",
                    "command": "/usr/bin/g++ @debug.rsp -c tools/launch/main.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/launch/main.cpp",
                    "command": "/usr/bin/g++ @release.rsp -c tools/launch/main.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/libs/core/src/participant_runtime.cpp",
                    "command": "/usr/bin/g++ @debug.rsp -c libs/core/src/participant_runtime.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/libs/core/src/participant_runtime.cpp",
                    "command": "/usr/bin/g++ @release.rsp -c libs/core/src/participant_runtime.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/bench_ecu/main.cpp",
                    "command": "/usr/bin/g++ @debug.rsp -c tools/bench_ecu/main.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/bench_ecu/main.cpp",
                    "command": "/usr/bin/g++ @release.rsp -c tools/bench_ecu/main.cpp",
                },
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc), encoding="utf-8")
            (bdir / "CMakeCache.txt").write_text(
                "CMAKE_BUILD_TYPE:STRING=Release\n"
                "CMAKE_CXX_COMPILER:FILEPATH=/usr/bin/g++\n"
                "CMAKE_CXX_FLAGS_RELEASE:STRING=-O3 -DNDEBUG\n",
                encoding="utf-8",
            )

            with mock.patch.object(bv_flags, "_compiler_banner", return_value="g++ (GCC) 14.2.0"):
                build_info, _ = bv_prov.extract_build_provenance(bdir, {"ndebug": True}, is_windows=False)

            self.assertEqual(build_info["flags_source"], "unavailable")
            for target_flags in build_info["targets"].values():
                self.assertEqual(target_flags, bv_flags._empty_target_flags())
                self.assertIsNone(target_flags["optimization_flags"])
            warn = build_info["flags_warning"] or ""
            self.assertIn("unreadable response file(s)", warn)
            self.assertIn("@debug.rsp", warn)
            self.assertIn("@release.rsp", warn)
            self.assertIn("vehicle_sil_launch", warn)
            self.assertIn("vehicle_sil_core", warn)
            self.assertIn("vehicle_sil_bench_ecu", warn)

    def test_partial_unreadable_response_file_warns_without_missing_tu_and_keeps_others(self):
        with tempfile.TemporaryDirectory() as tmp:
            bdir = Path(tmp)
            cc = [
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/launch/main.cpp",
                    "command": "/usr/bin/g++ -O3 @missing.rsp -c tools/launch/main.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/libs/core/src/participant_runtime.cpp",
                    "command": "/usr/bin/g++ -O3 -DNDEBUG -c libs/core/src/participant_runtime.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/bench_ecu/main.cpp",
                    "command": "/usr/bin/g++ -O3 -DNDEBUG -c tools/bench_ecu/main.cpp",
                },
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc), encoding="utf-8")
            (bdir / "CMakeCache.txt").write_text("CMAKE_BUILD_TYPE:STRING=Release\n", encoding="utf-8")

            with mock.patch.object(bv_flags, "_compiler_banner", return_value="g++ (GCC) 14.2.0"):
                build_info, _ = bv_prov.extract_build_provenance(bdir, {"ndebug": True}, is_windows=False)

            self.assertEqual(build_info["flags_source"], "compile_commands.json")
            self.assertEqual(build_info["targets"]["vehicle_sil_launch"], bv_flags._empty_target_flags())
            self.assertEqual(build_info["targets"]["vehicle_sil_core"]["effective_opt_level"], "-O3")
            self.assertEqual(build_info["targets"]["vehicle_sil_bench_ecu"]["effective_opt_level"], "-O3")
            warn = build_info["flags_warning"] or ""
            self.assertIn("unreadable response file(s)", warn)
            self.assertIn("vehicle_sil_launch (@missing.rsp)", warn)
            self.assertNotIn("missing target TU(s)", warn)

            # Target with both conflicting entries and an unreadable response file stays null and warns.
            cc_both = [
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/launch/main.cpp",
                    "command": "/usr/bin/g++ -O3 -DNDEBUG -c tools/launch/main.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/launch/main.cpp",
                    "command": "/usr/bin/g++ -O0 @missing.rsp -c tools/launch/main.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/libs/core/src/participant_runtime.cpp",
                    "command": "/usr/bin/g++ -O3 -DNDEBUG -c libs/core/src/participant_runtime.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/bench_ecu/main.cpp",
                    "command": "/usr/bin/g++ -O3 -DNDEBUG -c tools/bench_ecu/main.cpp",
                },
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc_both), encoding="utf-8")
            with mock.patch.object(bv_flags, "_compiler_banner", return_value="g++ (GCC) 14.2.0"):
                build_info2, _ = bv_prov.extract_build_provenance(bdir, {"ndebug": True}, is_windows=False)
            self.assertEqual(build_info2["targets"]["vehicle_sil_launch"], bv_flags._empty_target_flags())
            warn2 = build_info2["flags_warning"] or ""
            self.assertIn("ambiguous compile_commands.json entries for vehicle_sil_launch", warn2)
            self.assertIn("unreadable response file(s)", warn2)
            self.assertNotIn("missing target TU(s)", warn2)

    def test_response_file_depth_limit_oserror_and_compiler_token0_ignored(self):
        with tempfile.TemporaryDirectory() as tmp:
            bdir = Path(tmp)
            # Cycle / excessive nesting (depth >= 4) must flag remaining @rsp as unreadable.
            (bdir / "a.rsp").write_text("@b.rsp\n", encoding="utf-8")
            (bdir / "b.rsp").write_text("@c.rsp\n", encoding="utf-8")
            (bdir / "c.rsp").write_text("@d.rsp\n", encoding="utf-8")
            (bdir / "d.rsp").write_text("@e.rsp\n", encoding="utf-8")
            (bdir / "e.rsp").write_text("-O3 -DNDEBUG\n", encoding="utf-8")

            expanded, unreadable = bv_flags._expand_response_files(["@a.rsp", "-c", "main.cpp"], bdir, windows=False)
            self.assertEqual(unreadable, ["@e.rsp"])
            self.assertIn("@e.rsp", expanded)

            # Compiler path at tokens[0] starting with '@' must not be treated as a response file.
            cc = [
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/launch/main.cpp",
                    "command": "@tools/g++ -O3 -DNDEBUG -c tools/launch/main.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/libs/core/src/participant_runtime.cpp",
                    "command": "/usr/bin/g++ -O3 -DNDEBUG -c libs/core/src/participant_runtime.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/bench_ecu/main.cpp",
                    "command": "/usr/bin/g++ -O3 -DNDEBUG -c tools/bench_ecu/main.cpp",
                },
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc), encoding="utf-8")
            with mock.patch.object(bv_flags, "_compiler_banner", return_value="g++"):
                build_info, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=False)
            self.assertEqual(build_info["flags_source"], "compile_commands.json")
            self.assertEqual(build_info["targets"]["vehicle_sil_launch"]["effective_opt_level"], "-O3")
            self.assertIsNone(build_info["flags_warning"])

            # OSError while reading an existing response file must mark it unreadable.
            (bdir / "unreadable.rsp").write_text("-O3\n", encoding="utf-8")
            orig_read_bytes = Path.read_bytes

            def failing_read_bytes(self_path, *args, **kwargs):
                if self_path.name == "unreadable.rsp":
                    raise PermissionError("permission denied")
                return orig_read_bytes(self_path, *args, **kwargs)

            with mock.patch.object(Path, "read_bytes", failing_read_bytes):
                _, unreadable_os = bv_flags._expand_response_files(["@unreadable.rsp"], bdir, windows=False)
            self.assertEqual(unreadable_os, ["@unreadable.rsp"])

    def test_windows_mid_token_quotes_spaces_in_rsp_and_embedded_at_macros(self):
        with tempfile.TemporaryDirectory() as tmp:
            bdir = Path(tmp)
            rsp_dir = bdir / "dir with spaces"
            rsp_dir.mkdir()
            (rsp_dir / "flags.rsp").write_text('"-O3" "-DNDEBUG"\n', encoding="utf-8")
            cc = [
                {
                    "directory": tmp,
                    "file": f"{tmp}\\tools\\launch\\main.cpp",
                    "command": 'g++.exe @"dir with spaces/flags.rsp" -DMSG="\\"contact @admin\\"" -I"C:\\Users\\dev @work\\inc" -c main.cpp',
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}\\libs\\core\\src\\participant_runtime.cpp",
                    "command": 'g++.exe -O3 -DNDEBUG -DMSG="\\"contact @admin\\"" -c participant_runtime.cpp',
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}\\tools\\bench_ecu\\main.cpp",
                    "command": 'g++.exe -O3 -DNDEBUG -c main.cpp',
                },
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc), encoding="utf-8")
            with mock.patch.object(bv_flags, "_compiler_banner", return_value="g++"):
                build_info, _ = bv_prov.extract_build_provenance(bdir, {"ndebug": True}, is_windows=True)

            self.assertEqual(build_info["flags_source"], "compile_commands.json")
            self.assertEqual(build_info["targets"]["vehicle_sil_launch"]["effective_opt_level"], "-O3")
            self.assertTrue(build_info["targets"]["vehicle_sil_launch"]["ndebug"])
            self.assertIsNone(build_info["flags_warning"])

            # Unclosed quote inside a Windows .rsp must fail closed as unreadable.
            (bdir / "broken.rsp").write_text('"-O3 -DNDEBUG\n', encoding="utf-8")
            _, unreadable = bv_flags._expand_response_files(["@broken.rsp"], bdir, windows=True)
            self.assertEqual(unreadable, ["@broken.rsp"])

    def test_nested_response_file_resolves_relative_to_entry_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            bdir = Path(tmp)
            sub = bdir / "CMakeFiles" / "launch.dir"
            sub.mkdir(parents=True)
            (sub / "outer.rsp").write_text("@CMakeFiles/launch.dir/inner.rsp\n", encoding="utf-8")
            (sub / "inner.rsp").write_text("-O3 -DNDEBUG\n", encoding="utf-8")
            cc = [
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/launch/main.cpp",
                    "command": "/usr/bin/g++ @CMakeFiles/launch.dir/outer.rsp -c tools/launch/main.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/libs/core/src/participant_runtime.cpp",
                    "command": "/usr/bin/g++ -O3 -DNDEBUG -c libs/core/src/participant_runtime.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/bench_ecu/main.cpp",
                    "command": "/usr/bin/g++ -O3 -DNDEBUG -c tools/bench_ecu/main.cpp",
                },
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc), encoding="utf-8")
            with mock.patch.object(bv_flags, "_compiler_banner", return_value="g++"):
                build_info, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=False)

            self.assertEqual(build_info["flags_source"], "compile_commands.json")
            self.assertEqual(build_info["targets"]["vehicle_sil_launch"]["effective_opt_level"], "-O3")
            self.assertTrue(build_info["targets"]["vehicle_sil_launch"]["ndebug"])
            self.assertIsNone(build_info["flags_warning"])

    def test_utf16_bom_decoded_and_bomless_utf16_or_binary_rsp_fail_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            bdir = Path(tmp)
            # UTF-16LE with BOM (standard MSVC/MSBuild format) decodes cleanly.
            (bdir / "release_utf16.rsp").write_bytes("/O2 /DNDEBUG\n".encode("utf-16"))
            (bdir / "debug_utf16.rsp").write_bytes("/Od\n".encode("utf-16"))
            cc_valid = [
                {
                    "directory": tmp,
                    "file": f"{tmp}\\tools\\launch\\main.cpp",
                    "command": "cl.exe @release_utf16.rsp -c main.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}\\libs\\core\\src\\participant_runtime.cpp",
                    "command": "cl.exe /O2 /DNDEBUG -c participant_runtime.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}\\tools\\bench_ecu\\main.cpp",
                    "command": "cl.exe /O2 /DNDEBUG -c main.cpp",
                },
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc_valid), encoding="utf-8")
            with mock.patch.object(bv_flags, "_compiler_banner", return_value="cl"):
                info_valid, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=True)
            self.assertEqual(info_valid["flags_source"], "compile_commands.json")
            self.assertEqual(info_valid["targets"]["vehicle_sil_launch"]["effective_opt_level"], "/O2")
            self.assertTrue(info_valid["targets"]["vehicle_sil_launch"]["ndebug"])
            self.assertIsNone(info_valid["flags_warning"])

            # Conflicting UTF-16LE BOM debug vs release must be flagged ambiguous (never collapsed to []).
            cc_conflict = [
                {"directory": tmp, "file": f"{tmp}\\tools\\launch\\main.cpp", "command": "cl.exe @debug_utf16.rsp -c main.cpp"},
                {"directory": tmp, "file": f"{tmp}\\tools\\launch\\main.cpp", "command": "cl.exe @release_utf16.rsp -c main.cpp"},
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc_conflict), encoding="utf-8")
            with mock.patch.object(bv_flags, "_compiler_banner", return_value="cl"):
                info_conflict, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=True)
            self.assertEqual(info_conflict["flags_source"], "unavailable")
            self.assertIn("ambiguous", info_conflict["flags_warning"] or "")

            # BOM-less UTF-16LE (contains NUL bytes) and invalid binary must fail closed as unreadable.
            (bdir / "bomless_utf16.rsp").write_bytes("/O2 /DNDEBUG\n".encode("utf-16-le"))
            (bdir / "corrupt_bin.rsp").write_bytes(b"\x80\x81\xfe\x82")
            cc_bad = [
                {"directory": tmp, "file": f"{tmp}/tools/launch/main.cpp", "command": "/usr/bin/g++ @bomless_utf16.rsp -c main.cpp"},
                {"directory": tmp, "file": f"{tmp}/tools/launch/main.cpp", "command": "/usr/bin/g++ @corrupt_bin.rsp -c main.cpp"},
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc_bad), encoding="utf-8")
            with mock.patch.object(bv_flags, "_compiler_banner", return_value="g++"):
                info_bad, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=False)
            self.assertEqual(info_bad["flags_source"], "unavailable")
            self.assertEqual(info_bad["targets"]["vehicle_sil_launch"], bv_flags._empty_target_flags())
            warn_bad = info_bad["flags_warning"] or ""
            self.assertIn("unreadable response file(s)", warn_bad)
            self.assertIn("@bomless_utf16.rsp", warn_bad)
            self.assertIn("@corrupt_bin.rsp", warn_bad)

    def test_wrapper_prefixed_at_compiler_path_not_flagged_as_response_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            bdir = Path(tmp)
            cc = [
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/launch/main.cpp",
                    "command": "ccache @tools/g++ -O3 -DNDEBUG -c tools/launch/main.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/libs/core/src/participant_runtime.cpp",
                    "command": "env CCACHE_DIR=/tmp @tools/g++ -O3 -DNDEBUG -c libs/core/src/participant_runtime.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/bench_ecu/main.cpp",
                    "command": "/usr/bin/g++ -O3 -DNDEBUG -c tools/bench_ecu/main.cpp",
                },
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc), encoding="utf-8")
            with mock.patch.object(bv_flags, "_compiler_banner", return_value="g++"):
                build_info, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=False)

            self.assertEqual(build_info["flags_source"], "compile_commands.json")
            self.assertEqual(build_info["targets"]["vehicle_sil_launch"]["effective_opt_level"], "-O3")
            self.assertEqual(build_info["targets"]["vehicle_sil_core"]["effective_opt_level"], "-O3")
            self.assertIsNone(build_info["flags_warning"])

    def test_corrupt_cc_malformed_quotes_empty_cmd_and_cache_rsp_fail_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            bdir = Path(tmp)
            # 1. Corrupt compile_commands.json must not fall back to CMakeCache.txt.
            b_corrupt = bdir / "corrupt_cc"
            b_corrupt.mkdir()
            (b_corrupt / "compile_commands.json").write_text('[{"file": "tools/launch/main.cpp"', encoding="utf-8")
            (b_corrupt / "CMakeCache.txt").write_text(
                "CMAKE_BUILD_TYPE:STRING=Release\nCMAKE_CXX_FLAGS_RELEASE:STRING=-O3 -DNDEBUG\n",
                encoding="utf-8",
            )
            p_corrupt, _ = bv_prov.extract_build_provenance(b_corrupt, None, is_windows=False)
            self.assertEqual(p_corrupt["flags_source"], "unavailable")
            self.assertIn("unreadable or invalid compile_commands.json", p_corrupt["flags_warning"] or "")
            self.assertEqual(p_corrupt["targets"]["vehicle_sil_launch"], bv_flags._empty_target_flags())

            # 2. CMakeCache.txt expands @response_file and fails closed on missing @rsp or unclosed quotes.
            b_cache = bdir / "cache_rsp"
            b_cache.mkdir()
            (b_cache / "override_O0.rsp").write_text("-O0 -UNDEBUG\n", encoding="utf-8")
            (b_cache / "CMakeCache.txt").write_text(
                "CMAKE_BUILD_TYPE:STRING=Release\nCMAKE_CXX_FLAGS_RELEASE:STRING=-O3 -DNDEBUG @override_O0.rsp\n",
                encoding="utf-8",
            )
            with mock.patch.object(bv_flags, "_compiler_banner", return_value="g++"):
                p_cache, _ = bv_prov.extract_build_provenance(b_cache, None, is_windows=False)
            self.assertEqual(p_cache["flags_source"], "cmake_cache")
            self.assertEqual(p_cache["targets"]["vehicle_sil_launch"]["effective_opt_level"], "-O0")
            self.assertFalse(p_cache["targets"]["vehicle_sil_launch"]["ndebug"])

            (b_cache / "override_O0.rsp").unlink()
            p_cache_missing, _ = bv_prov.extract_build_provenance(b_cache, None, is_windows=False)
            self.assertEqual(p_cache_missing["flags_source"], "unavailable")
            self.assertIn("unreadable response file(s) in CMakeCache.txt", p_cache_missing["flags_warning"] or "")

            (b_cache / "CMakeCache.txt").write_text(
                'CMAKE_BUILD_TYPE:STRING=Release\nCMAKE_CXX_FLAGS_RELEASE:STRING=-DSTR="unclosed -O3\n',
                encoding="utf-8",
            )
            p_cache_quote, _ = bv_prov.extract_build_provenance(b_cache, None, is_windows=False)
            self.assertEqual(p_cache_quote["flags_source"], "unavailable")
            self.assertIn("malformed CMAKE_CXX_FLAGS", p_cache_quote["flags_warning"] or "")

            # 3. Unclosed quote or empty/compiler-less command in compile_commands.json fails closed cleanly.
            b_mal = bdir / "malformed_cc"
            b_mal.mkdir()
            (b_mal / "CMakeCache.txt").write_text(
                "CMAKE_BUILD_TYPE:STRING=Release\nCMAKE_CXX_FLAGS_RELEASE:STRING=-O3 -DNDEBUG\n",
                encoding="utf-8",
            )
            (b_mal / "compile_commands.json").write_text(
                json.dumps(
                    [
                        {
                            "directory": str(b_mal),
                            "file": "tools/launch/main.cpp",
                            "command": '/usr/bin/g++ -DSTR="unclosed -O3 -c tools/launch/main.cpp',
                        },
                        {
                            "directory": str(b_mal),
                            "file": "libs/core/src/participant_runtime.cpp",
                            "command": "ccache env FOO=1",
                        },
                    ]
                ),
                encoding="utf-8",
            )
            p_mal, _ = bv_prov.extract_build_provenance(b_mal, None, is_windows=False)
            self.assertEqual(p_mal["flags_source"], "unavailable")
            self.assertIn("malformed compile_commands.json command", p_mal["flags_warning"] or "")
            self.assertEqual(p_mal["targets"]["vehicle_sil_launch"], bv_flags._empty_target_flags())
            self.assertEqual(p_mal["targets"]["vehicle_sil_core"], bv_flags._empty_target_flags())

    def test_windows_gnu_rsp_quoting_multi_token_wrappers_and_literal_at_paths(self):
        with tempfile.TemporaryDirectory() as tmp:
            bdir = Path(tmp)
            (bdir / "gnu_flags.rsp").write_text("'-DMSG=hello @world' -DFOO=a\\ @b '-O3' '-DNDEBUG'\n", encoding="utf-8")
            at_inc = bdir / "@scope" / "inc"
            at_inc.mkdir(parents=True)

            cc_win_gnu = [
                {
                    "directory": tmp,
                    "file": f"{tmp}\\tools\\launch\\main.cpp",
                    "command": "cmake.exe -E env CCACHE_DIR=C:\\cache ccache.exe -o sloppiness=pch_defines g++.exe @gnu_flags.rsp -I @scope/inc -c main.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}\\libs\\core\\src\\participant_runtime.cpp",
                    "command": "env -u CCACHE_DISABLE @tools/g++.exe @gnu_flags.rsp -Xlinker @loader_path/libfoo.dylib -c participant_runtime.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}\\tools\\bench_ecu\\main.cpp",
                    "command": "x86_64-w64-mingw32-g++.exe @gnu_flags.rsp -c main.cpp",
                },
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc_win_gnu), encoding="utf-8")
            with mock.patch.object(bv_flags, "_compiler_banner", side_effect=lambda cp, _: f"banner:{cp}"):
                info, _ = bv_prov.extract_build_provenance(bdir, {"ndebug": True}, is_windows=True)

            self.assertEqual(info["flags_source"], "compile_commands.json")
            self.assertIsNone(info["flags_warning"])
            self.assertEqual(info["targets"]["vehicle_sil_launch"]["compiler_banner"], "banner:g++.exe")
            self.assertEqual(
                info["targets"]["vehicle_sil_core"]["compiler_banner"],
                f"banner:{bdir / '@tools/g++.exe'}",
            )
            for name in bv_cases.TARGET_TU_SUFFIXES:
                self.assertEqual(info["targets"][name]["effective_opt_level"], "-O3")
                self.assertTrue(info["targets"][name]["ndebug"])

    def test_chdir_wrappers_resolve_response_files_in_effective_dir(self):
        with tempfile.TemporaryDirectory() as tmp:
            bdir = Path(tmp)
            alt = bdir / "alt"
            alt_sub = alt / "sub"
            a_dir = bdir / "a"
            ab_dir = a_dir / "b"
            b_dir = bdir / "b"
            for d in (alt_sub, ab_dir, b_dir):
                d.mkdir(parents=True)

            # Poison original directory with -O0 same-named response files; none of these may be read.
            (bdir / "flags.rsp").write_text("-O0\n", encoding="utf-8")
            (bdir / "inner.rsp").write_text("-O0\n", encoding="utf-8")
            (a_dir / "flags.rsp").write_text("-O1\n", encoding="utf-8")

            # Effective-dir response files carry -O3 -DNDEBUG.
            (alt / "flags.rsp").write_text("-O3 -DNDEBUG\n", encoding="utf-8")
            (alt / "inner.rsp").write_text("-O3 -DNDEBUG\n", encoding="utf-8")
            (alt_sub / "outer.rsp").write_text("@inner.rsp\n", encoding="utf-8")
            (ab_dir / "flags.rsp").write_text("-O3 -DNDEBUG\n", encoding="utf-8")
            (b_dir / "flags.rsp").write_text("-O3 -DNDEBUG\n", encoding="utf-8")

            # 1. env -C / --chdir / -iCalt, cmake -E chdir, and nested @inner.rsp under alt/.
            cc_chdir = [
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/launch/main.cpp",
                    "command": "env -C alt /usr/bin/g++ @flags.rsp -c main.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/libs/core/src/participant_runtime.cpp",
                    "command": "cmake -E chdir alt /usr/bin/g++ @sub/outer.rsp -c participant_runtime.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/bench_ecu/main.cpp",
                    "arguments": ["env", "--chdir=alt", "/usr/bin/g++", "@flags.rsp", "-c", "main.cpp"],
                },
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc_chdir), encoding="utf-8")
            with mock.patch.object(bv_flags, "_compiler_banner", return_value="g++"):
                info, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=False)
            self.assertEqual(info["flags_source"], "compile_commands.json")
            self.assertIsNone(info["flags_warning"])
            for name in bv_cases.TARGET_TU_SUFFIXES:
                self.assertEqual(info["targets"][name]["optimization_flags"], ["-O3"])
                self.assertEqual(info["targets"][name]["effective_opt_level"], "-O3")
                self.assertTrue(info["targets"][name]["ndebug"])

            # 2. Chained wrappers (env -C a env -C b, cmake -E chdir a cmake -E chdir b) and
            # single-env repeated -C (GNU env last-wins: env -C a -C b -> b, not a/b).
            (ab_dir / "flags.rsp").write_text("-O2 -DNDEBUG\n", encoding="utf-8")
            cc_chained = [
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/launch/main.cpp",
                    "command": "env -C a env -i -C b /usr/bin/g++ @flags.rsp -c main.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/libs/core/src/participant_runtime.cpp",
                    "command": "cmake -E chdir a cmake -E chdir b cmake -E env FOO=1 ccache /usr/bin/g++ @flags.rsp -c participant_runtime.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/bench_ecu/main.cpp",
                    "command": "env -C a -C b /usr/bin/g++ @flags.rsp -c main.cpp",
                },
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc_chained), encoding="utf-8")
            with mock.patch.object(bv_flags, "_compiler_banner", return_value="g++"):
                info_chain, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=False)
            self.assertEqual(info_chain["flags_source"], "compile_commands.json")
            self.assertEqual(info_chain["targets"]["vehicle_sil_launch"]["effective_opt_level"], "-O2")
            self.assertEqual(info_chain["targets"]["vehicle_sil_core"]["effective_opt_level"], "-O2")
            self.assertEqual(info_chain["targets"]["vehicle_sil_bench_ecu"]["effective_opt_level"], "-O3")

            # 3. Missing response file in alt/ or nonexistent chdir target must NEVER fall back to directory/flags.rsp.
            (alt / "flags.rsp").unlink()
            (bdir / "CMakeCache.txt").write_text(
                "CMAKE_BUILD_TYPE:STRING=Release\nCMAKE_CXX_FLAGS_RELEASE:STRING=-O3 -DNDEBUG\n",
                encoding="utf-8",
            )
            cc_missing_in_alt = [
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/launch/main.cpp",
                    "command": "env -C alt /usr/bin/g++ @flags.rsp -c main.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/libs/core/src/participant_runtime.cpp",
                    "command": "env -C nonexistent /usr/bin/g++ @../flags.rsp -c participant_runtime.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/bench_ecu/main.cpp",
                    "command": "cmake -E chdir nonexistent /usr/bin/g++ @flags.rsp -c main.cpp",
                },
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc_missing_in_alt), encoding="utf-8")
            with mock.patch.object(bv_flags, "_compiler_banner", return_value="g++"):
                info_missing, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=False)
            self.assertEqual(info_missing["flags_source"], "unavailable")
            for target_flags in info_missing["targets"].values():
                self.assertEqual(target_flags, bv_flags._empty_target_flags())
            warn_missing = info_missing["flags_warning"] or ""
            self.assertIn("unreadable response file(s)", warn_missing)
            self.assertIn("@flags.rsp", warn_missing)
            self.assertIn("@../flags.rsp", warn_missing)

    def test_unsupported_chdir_and_shell_wrappers_fail_closed_without_reading_base_rsp(self):
        with tempfile.TemporaryDirectory() as tmp:
            bdir = Path(tmp)
            alt = bdir / "alt"
            alt.mkdir()
            (bdir / "flags.rsp").write_text("-O0\n", encoding="utf-8")
            (alt / "flags.rsp").write_text("-O3 -DNDEBUG\n", encoding="utf-8")
            (bdir / "CMakeCache.txt").write_text(
                "CMAKE_BUILD_TYPE:STRING=Release\nCMAKE_CXX_FLAGS_RELEASE:STRING=-O3 -DNDEBUG\n",
                encoding="utf-8",
            )

            posix_cases = [
                'sh -c "cd alt && /usr/bin/g++ @flags.rsp -c main.cpp"',
                "cd alt && /usr/bin/g++ @flags.rsp -c main.cpp",
                "env --ch=alt /usr/bin/g++ @flags.rsp -c main.cpp",
                "env -iCalt /usr/bin/g++ @flags.rsp -c main.cpp",
                "env -0 /usr/bin/g++ @flags.rsp -c main.cpp",
                "env --null /usr/bin/g++ @flags.rsp -c main.cpp",
                'env -iS "/usr/bin/g++ @flags.rsp -c main.cpp"',
                "ccache -other-flag /usr/bin/g++ @flags.rsp -c main.cpp",
                "cmake -E env --chdir=alt /usr/bin/g++ @flags.rsp -c main.cpp",
                "cmake -E time /usr/bin/g++ @flags.rsp -c main.cpp",
                "python3 wrap_chdir.py alt /usr/bin/g++ @flags.rsp -c main.cpp",
                "/usr/bin/g++ -O3 -c main.cpp && /usr/bin/g++ -O0 -c main.cpp",
                "/usr/bin/g++ $(cat alt/flags.rsp) -c main.cpp",
                '/usr/bin/g++ "$(cat alt/flags.rsp)" -c main.cpp',
                "/usr/bin/g++ `cat alt/flags.rsp` -c main.cpp",
                "/usr/bin/g++ $FLAGS -c main.cpp",
                "/usr/bin/g++ -O3 -c main.cpp\n/usr/bin/g++ -O0 -c main.cpp",
                "/usr/bin/g++ -O3 -c main.cpp\r\n/usr/bin/g++ -O0 -c main.cpp",
                "/usr/bin/g++ -O3 \\\n-O0 -c main.cpp",
                "/usr/bin/g++ \\\n@flags.rsp -c main.cpp",
                '/usr/bin/g++ -O3 "-O\\\n0" -c main.cpp',
                "/usr/bin/g++ -O3 -c main.cpp # -O0",
            ]
            for cmd in posix_cases:
                with self.subTest(posix_cmd=cmd):
                    cc = [{"directory": tmp, "file": f"{tmp}/tools/launch/main.cpp", "command": cmd}]
                    (bdir / "compile_commands.json").write_text(json.dumps(cc), encoding="utf-8")
                    with mock.patch.object(bv_flags, "_compiler_banner", return_value="g++"):
                        info, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=False)
                    self.assertEqual(info["flags_source"], "unavailable")
                    self.assertEqual(info["targets"]["vehicle_sil_launch"], bv_flags._empty_target_flags())
                    self.assertIn("malformed compile_commands.json command", info["flags_warning"] or "")

            win_cases = [
                'cmd.exe /c "cd alt && cl.exe @flags.rsp /c main.cpp"',
                "cl.exe /O2 /c main.cpp && cl.exe /Od /c main.cpp",
                "cl.exe /O2 /c main.cpp\ncl.exe /Od /c main.cpp",
                "cl.exe /O2 /c main.cpp\r\ncl.exe /Od /c main.cpp",
            ]
            for cmd in win_cases:
                with self.subTest(win_cmd=cmd):
                    cc = [{"directory": tmp, "file": f"{tmp}\\tools\\launch\\main.cpp", "command": cmd}]
                    (bdir / "compile_commands.json").write_text(json.dumps(cc), encoding="utf-8")
                    with mock.patch.object(bv_flags, "_compiler_banner", return_value="cl"):
                        info, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=True)
                    self.assertEqual(info["flags_source"], "unavailable")
                    self.assertEqual(info["targets"]["vehicle_sil_launch"], bv_flags._empty_target_flags())
                    self.assertIn("malformed compile_commands.json command", info["flags_warning"] or "")

            # Legitimately quoted shell metacharacters, single-quoted/escaped $, and arguments[] with $ must pass.
            cc_safe_quotes = [
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/launch/main.cpp",
                    "command": '/usr/bin/g++ -DSEP=";" -DMAC=\'a;b $FOO `x`\' -DESC=\\$BAR -O3 -DNDEBUG -c main.cpp',
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/libs/core/src/participant_runtime.cpp",
                    "arguments": ["/usr/bin/g++", "-DFOO=$BAR", "-DSEP=;", "-O3", "-DNDEBUG", "-c", "participant_runtime.cpp"],
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/bench_ecu/main.cpp",
                    "command": '/usr/bin/g++ -DSTR="\\$ESCAPED" -DFOO=#1 -O3 -DNDEBUG -c main.cpp',
                },
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc_safe_quotes), encoding="utf-8")
            with mock.patch.object(bv_flags, "_compiler_banner", return_value="g++"):
                info_safe, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=False)
            self.assertEqual(info_safe["flags_source"], "compile_commands.json")
            self.assertIsNone(info_safe["flags_warning"])
            for target_flags in info_safe["targets"].values():
                self.assertEqual(target_flags["effective_opt_level"], "-O3")
                self.assertTrue(target_flags["ndebug"])

    def test_null_command_malformed_types_and_compilerless_arguments_fail_closed(self):
        with tempfile.TemporaryDirectory() as tmp:
            bdir = Path(tmp)
            (bdir / "flags.rsp").write_text("-O3\n", encoding="utf-8")
            (bdir / "CMakeCache.txt").write_text(
                "CMAKE_BUILD_TYPE:STRING=Release\nCMAKE_CXX_FLAGS_RELEASE:STRING=-O3 -DNDEBUG\n",
                encoding="utf-8",
            )

            # 1. Partial: command: null for one TU must leave that target null (never optimization_flags: [])
            # with malformed warning and without false missing-TU warning.
            cc_partial_null = [
                {"directory": tmp, "file": f"{tmp}/tools/launch/main.cpp", "command": None},
                {
                    "directory": tmp,
                    "file": f"{tmp}/libs/core/src/participant_runtime.cpp",
                    "arguments": ["/usr/bin/g++", "-O3", "-DNDEBUG", "-c", "participant_runtime.cpp"],
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/bench_ecu/main.cpp",
                    "command": "/usr/bin/g++ -O3 -DNDEBUG -c main.cpp",
                },
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc_partial_null), encoding="utf-8")
            with mock.patch.object(bv_flags, "_compiler_banner", return_value="g++"):
                info_null, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=False)
            self.assertEqual(info_null["flags_source"], "compile_commands.json")
            self.assertEqual(info_null["targets"]["vehicle_sil_launch"], bv_flags._empty_target_flags())
            self.assertIsNone(info_null["targets"]["vehicle_sil_launch"]["optimization_flags"])
            self.assertEqual(info_null["targets"]["vehicle_sil_core"]["effective_opt_level"], "-O3")
            self.assertEqual(info_null["targets"]["vehicle_sil_bench_ecu"]["effective_opt_level"], "-O3")
            warn_null = info_null["flags_warning"] or ""
            self.assertIn("malformed compile_commands.json command for vehicle_sil_launch", warn_null)
            self.assertNotIn("missing target TU(s)", warn_null)

            # 2. Compiler-less arguments (e.g. ["-O3"] or ["-O3", "-DNDEBUG", "-c", "file.cpp"]) must fail closed.
            cc_compilerless = [
                {"directory": tmp, "file": f"{tmp}/tools/launch/main.cpp", "arguments": ["-O3"]},
                {
                    "directory": tmp,
                    "file": f"{tmp}/libs/core/src/participant_runtime.cpp",
                    "arguments": ["-O3", "-DNDEBUG", "-c", "participant_runtime.cpp"],
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/bench_ecu/main.cpp",
                    "command": "/usr/bin/g++ -O3 -DNDEBUG -c main.cpp",
                },
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc_compilerless), encoding="utf-8")
            with mock.patch.object(bv_flags, "_compiler_banner", return_value="g++"):
                info_cl, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=False)
            self.assertEqual(info_cl["flags_source"], "compile_commands.json")
            self.assertEqual(info_cl["targets"]["vehicle_sil_launch"], bv_flags._empty_target_flags())
            self.assertEqual(info_cl["targets"]["vehicle_sil_core"], bv_flags._empty_target_flags())
            self.assertEqual(info_cl["targets"]["vehicle_sil_bench_ecu"]["effective_opt_level"], "-O3")
            warn_cl = info_cl["flags_warning"] or ""
            self.assertIn("malformed compile_commands.json command for vehicle_sil_launch, vehicle_sil_core", warn_cl)
            self.assertNotIn("missing target TU(s)", warn_cl)

            # 3. Single/all malformed entries must be unavailable and never fall back to CMakeCache.txt.
            malformed_entries: list[tuple[str, dict, bool]] = [
                ("command_null", {"directory": tmp, "file": f"{tmp}/tools/launch/main.cpp", "command": None}, False),
                ("command_int", {"directory": tmp, "file": f"{tmp}/tools/launch/main.cpp", "command": 123}, False),
                ("command_list", {"directory": tmp, "file": f"{tmp}/tools/launch/main.cpp", "command": ["-O3"]}, False),
                ("command_literal_none", {"directory": tmp, "file": f"{tmp}/tools/launch/main.cpp", "command": "None"}, False),
                ("command_flag_only", {"directory": tmp, "file": f"{tmp}/tools/launch/main.cpp", "command": "-O3 -c main.cpp"}, False),
                ("command_ccache_flag_only", {"directory": tmp, "file": f"{tmp}/tools/launch/main.cpp", "command": "ccache -O3 -c main.cpp"}, False),
                ("command_env_flag_only", {"directory": tmp, "file": f"{tmp}/tools/launch/main.cpp", "command": "env -- -O3 -c main.cpp"}, False),
                ("args_null", {"directory": tmp, "file": f"{tmp}/tools/launch/main.cpp", "arguments": None}, False),
                ("args_empty", {"directory": tmp, "file": f"{tmp}/tools/launch/main.cpp", "arguments": []}, False),
                ("args_non_str", {"directory": tmp, "file": f"{tmp}/tools/launch/main.cpp", "arguments": ["/usr/bin/g++", 123]}, False),
                ("args_empty_compiler", {"directory": tmp, "file": f"{tmp}/tools/launch/main.cpp", "arguments": ["", "-O3"]}, False),
                ("args_rsp_only", {"directory": tmp, "file": f"{tmp}/tools/launch/main.cpp", "arguments": ["@flags.rsp", "-c", "main.cpp"]}, False),
                ("args_compiler_no_args", {"directory": tmp, "file": f"{tmp}/tools/launch/main.cpp", "arguments": ["/usr/bin/g++"]}, False),
                ("args_quoted_dash_gcc", {"directory": tmp, "file": f"{tmp}/tools/launch/main.cpp", "arguments": ['"--gcc"', "-O3", "-c", "main.cpp"]}, False),
                ("args_single_quoted_dash_cl", {"directory": tmp, "file": f"{tmp}/tools/launch/main.cpp", "arguments": ["'--cl'", "-O3", "-c", "main.cpp"]}, False),
                ("args_quoted_posix_compiler", {"directory": tmp, "file": f"{tmp}/tools/launch/main.cpp", "arguments": ['"/usr/bin/g++"', "-O3", "-c", "main.cpp"]}, False),
                ("win_args_msvc_flag_only", {"directory": tmp, "file": f"{tmp}\\tools\\launch\\main.cpp", "arguments": ["/O2", "/c", "main.cpp"]}, True),
                ("win_args_slash_cl_flag", {"directory": tmp, "file": f"{tmp}\\tools\\launch\\main.cpp", "arguments": ["/cl", "/O2", "/c", "main.cpp"]}, True),
                ("win_args_msvc_include_cl", {"directory": tmp, "file": f"{tmp}\\tools\\launch\\main.cpp", "arguments": ["/I/path/to/cl", "/O2", "/c", "main.cpp"]}, True),
                ("win_args_msvc_fo_cc", {"directory": tmp, "file": f"{tmp}\\tools\\launch\\main.cpp", "arguments": ["/Fo/build/cc", "/O2", "/c", "main.cpp"]}, True),
                ("win_drive_relative_compiler", {"directory": tmp, "file": f"{tmp}\\tools\\launch\\main.cpp", "arguments": ["D:g++.exe", "-O3", "-c", "main.cpp"]}, True),
                ("missing_cmd_and_args", {"directory": tmp, "file": f"{tmp}/tools/launch/main.cpp"}, False),
                ("dir_null", {"directory": None, "file": f"{tmp}/tools/launch/main.cpp", "command": "/usr/bin/g++ -O3 -c main.cpp"}, False),
                ("dir_relative", {"directory": "rel/dir", "file": f"{tmp}/tools/launch/main.cpp", "command": "/usr/bin/g++ -O3 -c main.cpp"}, False),
                ("dir_missing", {"file": f"{tmp}/tools/launch/main.cpp", "command": "/usr/bin/g++ -O3 -c main.cpp"}, False),
            ]
            for label, entry, is_win in malformed_entries:
                with self.subTest(case=label):
                    (bdir / "compile_commands.json").write_text(json.dumps([entry]), encoding="utf-8")
                    with mock.patch.object(bv_flags, "_compiler_banner", return_value="g++"):
                        info_m, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=is_win)
                    self.assertEqual(info_m["flags_source"], "unavailable")
                    for target_flags in info_m["targets"].values():
                        self.assertEqual(target_flags, bv_flags._empty_target_flags())
                    self.assertIn("malformed compile_commands.json command for vehicle_sil_launch", info_m["flags_warning"] or "")

            # 4. Non-dict elements or null/empty/whitespace file entries must not fall back to CMakeCache.txt.
            for label, payload in [
                ("non_dict_element", [None]),
                ("null_file_entry", [{"directory": tmp, "file": None, "command": "/usr/bin/g++ -O3 -c main.cpp"}]),
                ("empty_file_entry", [{"directory": tmp, "file": "", "command": "/usr/bin/g++ -O3 -c main.cpp"}]),
                ("whitespace_file_entry", [{"directory": tmp, "file": "   ", "command": "/usr/bin/g++ -O3 -c main.cpp"}]),
            ]:
                with self.subTest(corrupt=label):
                    (bdir / "compile_commands.json").write_text(json.dumps(payload), encoding="utf-8")
                    info_bad, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=False)
                    self.assertEqual(info_bad["flags_source"], "unavailable")
                    self.assertIsNotNone(info_bad["flags_warning"])
                    for target_flags in info_bad["targets"].values():
                        self.assertEqual(target_flags, bv_flags._empty_target_flags())

            # 5. Legitimate compiler invocation with no -O flag still records optimization_flags: [].
            cc_unopt = [
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/launch/main.cpp",
                    "arguments": ["/usr/bin/g++", "-c", "main.cpp"],
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/libs/core/src/participant_runtime.cpp",
                    "arguments": ["/usr/bin/g++", "-c", "participant_runtime.cpp"],
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/bench_ecu/main.cpp",
                    "arguments": ["/usr/bin/g++", "-c", "main.cpp"],
                },
            ]
            (bdir / "CMakeCache.txt").unlink()
            (bdir / "compile_commands.json").write_text(json.dumps(cc_unopt), encoding="utf-8")
            with mock.patch.object(bv_flags, "_compiler_banner", return_value="g++"):
                info_unopt, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=False)
            self.assertEqual(info_unopt["flags_source"], "compile_commands.json")
            self.assertIsNone(info_unopt["flags_warning"])
            for target_flags in info_unopt["targets"].values():
                self.assertEqual(target_flags["optimization_flags"], [])
                self.assertIsNone(target_flags["effective_opt_level"])

    def test_relative_compiler_resolved_in_effective_dir_and_ambiguity_detected(self):
        with tempfile.TemporaryDirectory() as tmp:
            bdir = Path(tmp)
            alt1 = bdir / "alt1"
            alt2 = bdir / "alt2"
            alt1.mkdir()
            alt2.mkdir()
            (bdir / "flags.rsp").write_text("-O0\n", encoding="utf-8")
            (alt1 / "flags.rsp").write_text("-O3 -DNDEBUG\n", encoding="utf-8")

            if os.name != "nt":
                for d, banner in [
                    (bdir, "POISON_IN_BASE 0.0"),
                    (alt1, "g++ (GCC) 14.2.0"),
                    (alt2, "clang version 22.1.8"),
                ]:
                    exe = d / "my-g++"
                    exe.write_text(f"#!/bin/sh\necho '{banner}'\n", encoding="utf-8")
                    exe.chmod(0o755)

                cc_rel = [
                    {
                        "directory": tmp,
                        "file": f"{tmp}/{suffix}",
                        "command": "env -C alt1 ./my-g++ @flags.rsp -c x.cpp",
                    }
                    for suffix in bv_cases.TARGET_TU_SUFFIXES.values()
                ]
                (bdir / "compile_commands.json").write_text(json.dumps(cc_rel), encoding="utf-8")

                # Must resolve ./my-g++ in alt1 regardless of caller cwd (repo root or bdir with poison binary).
                info_root, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=False)
                self.assertEqual(info_root["flags_source"], "compile_commands.json")
                self.assertEqual(info_root["targets"]["vehicle_sil_launch"]["compiler_banner"], "g++ (GCC) 14.2.0")
                self.assertEqual(info_root["targets"]["vehicle_sil_launch"]["effective_opt_level"], "-O3")
                self.assertIsNone(info_root["flags_warning"])

                old_cwd = os.getcwd()
                try:
                    os.chdir(bdir)
                    info_bdir, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=False)
                finally:
                    os.chdir(old_cwd)
                self.assertEqual(info_bdir["targets"]["vehicle_sil_launch"]["compiler_banner"], "g++ (GCC) 14.2.0")

            # Conflicting relative compilers across alt1 vs alt2 must trigger ambiguity even when banner is None.
            cc_amb = [
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/launch/main.cpp",
                    "command": "env -C alt1 ./my-g++ -O3 -DNDEBUG -c main.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/launch/main.cpp",
                    "command": "env -C alt2 ./my-g++ -O3 -DNDEBUG -c main.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/libs/core/src/participant_runtime.cpp",
                    "command": "env -C alt1 ./my-g++ -O3 -DNDEBUG -c participant_runtime.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/bench_ecu/main.cpp",
                    "command": "env -C alt1 ./my-g++ -O3 -DNDEBUG -c main.cpp",
                },
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc_amb), encoding="utf-8")
            with mock.patch.object(bv_flags, "_compiler_banner", return_value=None):
                info_amb, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=False)
            self.assertEqual(info_amb["flags_source"], "compile_commands.json")
            self.assertEqual(info_amb["targets"]["vehicle_sil_launch"], bv_flags._empty_target_flags())
            self.assertIn("ambiguous compile_commands.json entries for vehicle_sil_launch", info_amb["flags_warning"] or "")

            # Nonexistent effective_dir with a relative compiler must fail closed (never execute in caller cwd).
            cc_missing_dir = [
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/launch/main.cpp",
                    "command": "env -C nonexistent ./my-g++ -O3 -c main.cpp",
                }
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc_missing_dir), encoding="utf-8")
            with mock.patch.object(bv_flags, "_compiler_banner", side_effect=AssertionError("must not invoke banner")):
                info_nonexist, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=False)
            self.assertEqual(info_nonexist["flags_source"], "unavailable")
            self.assertEqual(info_nonexist["targets"]["vehicle_sil_launch"], bv_flags._empty_target_flags())
            self.assertIn("malformed compile_commands.json command for vehicle_sil_launch", info_nonexist["flags_warning"] or "")

    def test_compiler_token_real_world_names_and_windows_drive_relative_paths(self):
        with tempfile.TemporaryDirectory() as tmp:
            bdir = Path(tmp)
            valid_compilers = [
                ("x86_64-w64-mingw32-g++-posix", False),
                ("x86_64-w64-mingw32-g++-win32", False),
                ("g++-mp-14", False),
                ("/usr/bin/g++.real", False),
                ("/usr/bin/clang++.real", False),
                ("C:\\emsdk\\em++.bat", True),
                ("armclang++", False),
                ("icx-cl", False),
                ("mpicxx", False),
                ("mpic++", False),
            ]
            for compiler, is_win in valid_compilers:
                with self.subTest(compiler=compiler):
                    self.assertTrue(bv_flags._is_plausible_compiler_token(compiler, windows=is_win))

            # Windows drive-relative paths (e.g. D:flags.rsp, C:alt) must fail closed and never escape base_dir.
            self.assertIsNone(bv_flags._resolve_path_in_dir(bdir, "D:flags.rsp", windows=True))
            self.assertIsNone(bv_flags._resolve_path_in_dir(bdir, "C:alt", windows=True))
            (bdir / "flags.rsp").write_text("-O0\n", encoding="utf-8")
            (bdir / "CMakeCache.txt").write_text(
                "CMAKE_BUILD_TYPE:STRING=Release\nCMAKE_CXX_FLAGS_RELEASE:STRING=-O3 -DNDEBUG\n",
                encoding="utf-8",
            )
            cc_drive_rel_rsp = [
                {
                    "directory": tmp,
                    "file": f"{tmp}\\tools\\launch\\main.cpp",
                    "command": "cl.exe @D:flags.rsp /c main.cpp",
                }
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc_drive_rel_rsp), encoding="utf-8")
            with mock.patch.object(bv_flags, "_compiler_banner", return_value="cl"):
                info_dr, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=True)
            self.assertEqual(info_dr["flags_source"], "unavailable")
            self.assertEqual(info_dr["targets"]["vehicle_sil_launch"], bv_flags._empty_target_flags())
            self.assertIn("unreadable response file(s)", info_dr["flags_warning"] or "")
            self.assertIn("@D:flags.rsp", info_dr["flags_warning"] or "")

            cc_drive_rel_chdir = [
                {
                    "directory": tmp,
                    "file": f"{tmp}\\tools\\launch\\main.cpp",
                    "command": "cmake.exe -E chdir D:alt cl.exe @flags.rsp /c main.cpp",
                }
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc_drive_rel_chdir), encoding="utf-8")
            with mock.patch.object(bv_flags, "_compiler_banner", return_value="cl"):
                info_dc, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=True)
            self.assertEqual(info_dc["flags_source"], "unavailable")
            self.assertEqual(info_dc["targets"]["vehicle_sil_launch"], bv_flags._empty_target_flags())
            self.assertIn("malformed compile_commands.json command", info_dc["flags_warning"] or "")

    def test_windows_msys2_path_semantics_and_compiler_identity_normalization(self):
        with tempfile.TemporaryDirectory() as tmp:
            bdir = Path(tmp)
            tmp_norm = str(bdir).replace("\\", "/")
            tmp_prefix = tmp_norm.rstrip("/") + "/"
            alt1 = bdir / "alt1"
            alt2 = bdir / "alt2"
            alt1.mkdir()
            alt2.mkdir()
            (bdir / "flags.rsp").write_text("-O3 -DNDEBUG\n", encoding="utf-8")

            class _MsysSimulatedPath(type(Path())):
                """Simulate MSYS2 UCRT64 WindowsPath: drive-required is_absolute() and '/' str()."""

                def is_absolute(self) -> bool:
                    raw = super().__str__()
                    if PureWindowsPath(raw).is_absolute():
                        return True
                    norm = raw.replace("\\", "/")
                    return norm == tmp_norm or norm.startswith(tmp_prefix)

                def __str__(self) -> str:
                    return super().__str__().replace("\\", "/")

            msys_bdir = _MsysSimulatedPath(tmp)
            self.assertFalse(_MsysSimulatedPath("/usr/bin/g++").is_absolute())
            self.assertEqual(
                str(_MsysSimulatedPath(r"C:\msys64\ucrt64\bin\g++.exe")),
                "C:/msys64/ucrt64/bin/g++.exe",
            )

            # 1. Under simulated WindowsPath (where Path("/usr/bin/g++").is_absolute() is False),
            # is_windows=False must still recognize POSIX absolute paths in _validate_entry_dir,
            # _resolve_path_in_dir, and _resolve_compiler_path (even when effective_dir does not exist).
            with mock.patch.object(bv_flags, "Path", _MsysSimulatedPath):
                self.assertIsNotNone(bv_flags._validate_entry_dir("/tmp/posix-build", windows=False))
                self.assertIsNone(bv_flags._validate_entry_dir("rel/dir", windows=False))
                self.assertIsNotNone(
                    bv_flags._resolve_path_in_dir(msys_bdir / "nonexistent", "/usr/bin/g++", windows=False)
                )
                self.assertIsNone(
                    bv_flags._resolve_path_in_dir(msys_bdir / "nonexistent", "../flags.rsp", windows=False)
                )
                self.assertEqual(
                    bv_flags._resolve_compiler_path("/usr/bin/g++", msys_bdir / "nonexistent", windows=False),
                    "/usr/bin/g++",
                )

                cc_posix_missing = [
                    {
                        "directory": tmp,
                        "file": f"{tmp}/libs/core/src/participant_runtime.cpp",
                        "command": "env -C nonexistent /usr/bin/g++ @../flags.rsp -c participant_runtime.cpp",
                    },
                    {
                        "directory": tmp,
                        "file": f"{tmp}/tools/bench_ecu/main.cpp",
                        "command": "cmake -E chdir nonexistent /usr/bin/g++ @flags.rsp -c main.cpp",
                    },
                ]
                (bdir / "compile_commands.json").write_text(json.dumps(cc_posix_missing), encoding="utf-8")
                seen_posix: list[str] = []
                with mock.patch.object(bv_flags, "_compiler_banner", side_effect=lambda cp, _: seen_posix.append(cp) or "g++"
                ):
                    info_posix, _ = bv_prov.extract_build_provenance(msys_bdir, None, is_windows=False)
                self.assertEqual(info_posix["flags_source"], "unavailable")
                self.assertEqual(seen_posix, ["/usr/bin/g++", "/usr/bin/g++"])
                warn_posix = info_posix["flags_warning"] or ""
                self.assertIn("unreadable response file(s)", warn_posix)
                self.assertIn("@../flags.rsp", warn_posix)
                self.assertIn("@flags.rsp", warn_posix)
                self.assertNotIn("malformed compile_commands.json command", warn_posix)

                # Relative compiler in nonexistent effective_dir still fails closed without invoking banner.
                cc_rel_missing = [
                    {
                        "directory": tmp,
                        "file": f"{tmp}/tools/launch/main.cpp",
                        "command": "env -C nonexistent ./my-g++ -O3 -c main.cpp",
                    }
                ]
                (bdir / "compile_commands.json").write_text(json.dumps(cc_rel_missing), encoding="utf-8")
                with mock.patch.object(bv_flags, "_compiler_banner", side_effect=AssertionError("must not invoke banner")):
                    info_rel_missing, _ = bv_prov.extract_build_provenance(msys_bdir, None, is_windows=False)
                self.assertEqual(info_rel_missing["flags_source"], "unavailable")
                self.assertIn("malformed compile_commands.json command", info_rel_missing["flags_warning"] or "")

                # 2. Under MSYS2 str(Path) slash rewriting, already-absolute Windows compiler paths keep
                # their original backslash style and do not require effective_dir to exist.
                cc_win_preserve = [
                    {
                        "directory": tmp,
                        "file": f"{tmp}\\tools\\launch\\main.cpp",
                        "command": '"C:\\msys64\\ucrt64\\bin\\ccache.exe" "C:\\msys64\\ucrt64\\bin\\g++.exe" @flags.rsp -c main.cpp',
                    },
                    {
                        "directory": tmp,
                        "file": f"{tmp}\\libs\\core\\src\\participant_runtime.cpp",
                        "command": 'cmake.exe -E chdir nonexistent "C:\\msys64\\ucrt64\\bin\\g++.exe" @../flags.rsp -c participant_runtime.cpp',
                    },
                    {
                        "directory": tmp,
                        "file": f"{tmp}\\tools\\bench_ecu\\main.cpp",
                        "command": '"C:\\msys64\\ucrt64\\bin\\g++.exe" -O3 -DNDEBUG -c main.cpp',
                    },
                ]
                (bdir / "compile_commands.json").write_text(json.dumps(cc_win_preserve), encoding="utf-8")
                seen_win: list[str] = []
                with mock.patch.object(bv_flags, "_compiler_banner", side_effect=lambda cp, _: seen_win.append(cp) or "g++ (GCC) 14.2.0"
                ):
                    info_win, _ = bv_prov.extract_build_provenance(msys_bdir, None, is_windows=True)
                self.assertEqual(seen_win, [r"C:\msys64\ucrt64\bin\g++.exe"] * 3)
                self.assertEqual(info_win["flags_source"], "compile_commands.json")
                self.assertEqual(info_win["targets"]["vehicle_sil_launch"]["effective_opt_level"], "-O3")
                self.assertEqual(info_win["targets"]["vehicle_sil_core"], bv_flags._empty_target_flags())
                warn_win = info_win["flags_warning"] or ""
                self.assertIn("unreadable response file(s)", warn_win)
                self.assertIn("@../flags.rsp", warn_win)
                self.assertNotIn("malformed compile_commands.json command", warn_win)

            # 3. Duplicate entries with equivalent Windows slash/case/dot spellings or POSIX dot/slash
            # spellings compare equal, while distinct compilers / chdir relative compilers remain ambiguous.
            cc_win_equiv = [
                {
                    "directory": tmp,
                    "file": f"{tmp}\\tools\\launch\\main.cpp",
                    "command": '"C:\\msys64\\ucrt64\\bin\\g++.exe" -O3 -DNDEBUG -c main.cpp',
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}\\tools\\launch\\main.cpp",
                    "command": '"c:/msys64/ucrt64/bin/./g++.exe" -O3 -DNDEBUG -c main.cpp',
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}\\libs\\core\\src\\participant_runtime.cpp",
                    "command": '"C:/msys64/ucrt64/bin/g++.exe" -O3 -DNDEBUG -c participant_runtime.cpp',
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}\\tools\\bench_ecu\\main.cpp",
                    "command": '"C:\\msys64\\ucrt64\\bin\\g++.exe" -O3 -DNDEBUG -c main.cpp',
                },
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc_win_equiv), encoding="utf-8")
            with mock.patch.object(bv_flags, "_compiler_banner", return_value="g++ (GCC) 14.2.0"):
                info_win_eq, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=True)
            self.assertEqual(info_win_eq["flags_source"], "compile_commands.json")
            self.assertIsNone(info_win_eq["flags_warning"])
            self.assertEqual(info_win_eq["targets"]["vehicle_sil_launch"]["effective_opt_level"], "-O3")

            cc_posix_equiv = [
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/launch/main.cpp",
                    "command": "/usr/bin/g++ -O3 -DNDEBUG -c main.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/launch/main.cpp",
                    "command": "/usr/bin/./g++ -O3 -DNDEBUG -c main.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/libs/core/src/participant_runtime.cpp",
                    "command": "/usr/bin/g++ -O3 -DNDEBUG -c participant_runtime.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}/tools/bench_ecu/main.cpp",
                    "command": "/usr/bin/g++ -O3 -DNDEBUG -c main.cpp",
                },
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc_posix_equiv), encoding="utf-8")
            with mock.patch.object(bv_flags, "_compiler_banner", return_value="g++ (GCC) 14.2.0"):
                info_posix_eq, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=False)
            self.assertEqual(info_posix_eq["flags_source"], "compile_commands.json")
            self.assertIsNone(info_posix_eq["flags_warning"])

            cc_win_diff = [
                {
                    "directory": tmp,
                    "file": f"{tmp}\\tools\\launch\\main.cpp",
                    "command": "cmake.exe -E chdir alt1 ./my-g++.exe -O3 -DNDEBUG -c main.cpp",
                },
                {
                    "directory": tmp,
                    "file": f"{tmp}\\tools\\launch\\main.cpp",
                    "command": "cmake.exe -E chdir alt2 ./my-g++.exe -O3 -DNDEBUG -c main.cpp",
                },
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc_win_diff), encoding="utf-8")
            with mock.patch.object(bv_flags, "_compiler_banner", return_value=None):
                info_win_diff, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=True)
            self.assertEqual(info_win_diff["flags_source"], "unavailable")
            self.assertIn("ambiguous compile_commands.json entries for vehicle_sil_launch", info_win_diff["flags_warning"] or "")


@unittest.skipUnless(shutil.which("git"), "git executable is required for dependency provenance tests")
class TestDependencyProvenance(unittest.TestCase):
    @staticmethod
    def _git(cwd: Path, *args: str) -> str:
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith("GIT_")}
        env.update(
            {
                "GIT_AUTHOR_NAME": "Test Author",
                "GIT_AUTHOR_EMAIL": "test@example.com",
                "GIT_COMMITTER_NAME": "Test Author",
                "GIT_COMMITTER_EMAIL": "test@example.com",
                "GIT_CONFIG_GLOBAL": os.devnull,
                "GIT_CONFIG_SYSTEM": os.devnull,
            }
        )
        proc = subprocess.run(
            ["git", *args],
            cwd=cwd,
            env=env,
            check=True,
            capture_output=True,
            text=True,
            encoding="utf-8",
            stdin=subprocess.DEVNULL,
        )
        return proc.stdout.strip()

    def _init_repo_with_commit(
        self, repo_dir: Path, filename: str, tag: str, *, separate_git_dir: Path | None = None
    ) -> str:
        repo_dir.mkdir(parents=True, exist_ok=True)
        if separate_git_dir is not None:
            separate_git_dir.parent.mkdir(parents=True, exist_ok=True)
            self._git(repo_dir, "init", f"--separate-git-dir={separate_git_dir.as_posix()}")
        else:
            self._git(repo_dir, "init")
        (repo_dir / filename).write_text("hello\n", encoding="utf-8")
        self._git(repo_dir, "add", filename)
        self._git(repo_dir, "commit", "-m", f"init {filename}")
        self._git(repo_dir, "tag", tag)
        return self._git(repo_dir, "rev-parse", "HEAD")

    def test_uninitialized_silkit_submodule_records_null_not_parent_repo(self):
        with tempfile.TemporaryDirectory() as tmp:
            parent = Path(tmp) / "repo"
            parent_sha = self._init_repo_with_commit(parent, "README.md", "v9.9.9-parent")
            silkit_dir = parent / "external" / "sil-kit"
            silkit_dir.mkdir(parents=True)

            repo_info, deps_info = bv_prov._collect_repo_and_dependency_provenance(
                {"vehicle_sil": "0.4.0", "features": []},
                {},
                root=parent,
            )
            self.assertEqual(repo_info["git_commit"], parent_sha)
            self.assertIsNone(deps_info["sil_kit"]["submodule_commit"])
            self.assertIsNone(deps_info["sil_kit"]["tag"])

            # Even if a bogus empty .git directory exists inside external/sil-kit (causing git to climb to parent),
            # --show-toplevel verification must prevent attributing parent's HEAD/tag to SIL Kit.
            (silkit_dir / ".git").mkdir()
            _, deps_info2 = bv_prov._collect_repo_and_dependency_provenance(
                {"vehicle_sil": "0.4.0", "features": []},
                {},
                root=parent,
            )
            self.assertIsNone(deps_info2["sil_kit"]["submodule_commit"])
            self.assertIsNone(deps_info2["sil_kit"]["tag"])

            # Degenerate .git file pointing back to parent's .git must also be rejected via --git-dir comparison.
            (silkit_dir / ".git").rmdir()
            (silkit_dir / ".git").write_text(f"gitdir: {(parent / '.git').as_posix()}\n", encoding="utf-8")
            _, deps_info3 = bv_prov._collect_repo_and_dependency_provenance(
                {"vehicle_sil": "0.4.0", "features": []},
                {},
                root=parent,
            )
            self.assertIsNone(deps_info3["sil_kit"]["submodule_commit"])
            self.assertIsNone(deps_info3["sil_kit"]["tag"])

    def test_git_dir_env_var_does_not_leak_parent_repo_into_silkit(self):
        with tempfile.TemporaryDirectory() as tmp:
            parent = Path(tmp) / "repo"
            parent_sha = self._init_repo_with_commit(parent, "README.md", "v9.9.9-parent")
            silkit_dir = parent / "external" / "sil-kit"
            silkit_sha = self._init_repo_with_commit(silkit_dir, "CMakeLists.txt", "v5.0.8-silkit")
            self.assertNotEqual(parent_sha, silkit_sha)

            # Even when GIT_DIR / GIT_WORK_TREE are exported (e.g. from a git hook or worktree runner),
            # external/sil-kit must still read its own HEAD/tag and never parent's.
            with mock.patch.dict(
                os.environ,
                {"GIT_DIR": str(parent / ".git"), "GIT_WORK_TREE": str(parent)},
            ):
                repo_info, deps_info = bv_prov._collect_repo_and_dependency_provenance(
                    {"vehicle_sil": "0.4.0", "features": []},
                    {},
                    root=parent,
                )
            self.assertEqual(repo_info["git_commit"], parent_sha)
            self.assertEqual(deps_info["sil_kit"]["submodule_commit"], silkit_sha)
            self.assertEqual(deps_info["sil_kit"]["tag"], "v5.0.8-silkit")

            # Also verify uninitialized external/sil-kit stays None under exported GIT_DIR.
            parent_uninit = Path(tmp) / "repo_uninit"
            parent_uninit_sha = self._init_repo_with_commit(parent_uninit, "README.md", "v9.9.9-uninit")
            (parent_uninit / "external" / "sil-kit").mkdir(parents=True)
            with mock.patch.dict(
                os.environ,
                {"GIT_DIR": str(parent_uninit / ".git"), "GIT_WORK_TREE": str(parent_uninit)},
            ):
                repo_info2, deps_info2 = bv_prov._collect_repo_and_dependency_provenance(
                    {"vehicle_sil": "0.4.0", "features": []},
                    {},
                    root=parent_uninit,
                )
            self.assertEqual(repo_info2["git_commit"], parent_uninit_sha)
            self.assertIsNone(deps_info2["sil_kit"]["submodule_commit"])
            self.assertIsNone(deps_info2["sil_kit"]["tag"])

    def test_initialized_silkit_repo_records_own_commit_and_tag(self):
        with tempfile.TemporaryDirectory() as tmp:
            parent = Path(tmp) / "repo"
            parent_sha = self._init_repo_with_commit(parent, "README.md", "v9.9.9-parent")
            silkit_dir = parent / "external" / "sil-kit"
            silkit_sha = self._init_repo_with_commit(silkit_dir, "CMakeLists.txt", "v5.0.8-silkit")

            self.assertNotEqual(parent_sha, silkit_sha)
            repo_info, deps_info = bv_prov._collect_repo_and_dependency_provenance(
                {"vehicle_sil": "0.4.0", "features": ["control-server"]},
                {"VEHICLE_SIL_STATIC": "ON"},
                root=parent,
            )
            self.assertEqual(repo_info["git_commit"], parent_sha)
            self.assertEqual(deps_info["sil_kit"]["submodule_commit"], silkit_sha)
            self.assertEqual(deps_info["sil_kit"]["tag"], "v5.0.8-silkit")
            self.assertTrue(deps_info["sil_kit"]["static_linked"])
            self.assertTrue(deps_info["control_server_built"])

            # Also verify submodule-style .git file (gitdir pointer via --separate-git-dir).
            parent2 = Path(tmp) / "repo_gitfile"
            parent2_sha = self._init_repo_with_commit(parent2, "README.md", "v9.9.9-parent2")
            silkit_dir2 = parent2 / "external" / "sil-kit"
            gitdir2 = parent2 / ".git" / "modules" / "external" / "sil-kit"
            silkit_sha2 = self._init_repo_with_commit(
                silkit_dir2, "CMakeLists.txt", "v5.0.8-submod", separate_git_dir=gitdir2
            )
            self.assertTrue((silkit_dir2 / ".git").is_file())
            self.assertNotEqual(parent2_sha, silkit_sha2)
            repo_info2, deps_info2 = bv_prov._collect_repo_and_dependency_provenance(
                {"vehicle_sil": "0.4.0", "features": []},
                {},
                root=parent2,
            )
            self.assertEqual(repo_info2["git_commit"], parent2_sha)
            self.assertEqual(deps_info2["sil_kit"]["submodule_commit"], silkit_sha2)
            self.assertEqual(deps_info2["sil_kit"]["tag"], "v5.0.8-submod")

    def test_linked_worktree_parent_rejects_degenerate_main_gitdir_and_accepts_own_submodule(self):
        with tempfile.TemporaryDirectory() as tmp:
            main_repo = Path(tmp) / "main_repo"
            main_sha = self._init_repo_with_commit(main_repo, "README.md", "v9.9.9-main")
            wt_dir = Path(tmp) / "linked_wt"
            self._git(main_repo, "worktree", "add", "-b", "wt-branch", wt_dir.as_posix())

            # Degenerate external/sil-kit/.git pointing to parent's main .git (different --git-dir from worktree,
            # but identical --git-common-dir) must be rejected and never leak parent's HEAD/tag.
            silkit_dir = wt_dir / "external" / "sil-kit"
            silkit_dir.mkdir(parents=True)
            (silkit_dir / ".git").write_text(f"gitdir: {(main_repo / '.git').as_posix()}\n", encoding="utf-8")
            repo_info, deps_info = bv_prov._collect_repo_and_dependency_provenance(
                {"vehicle_sil": "0.4.0", "features": []},
                {},
                root=wt_dir,
            )
            self.assertEqual(repo_info["git_commit"], main_sha)
            self.assertIsNone(deps_info["sil_kit"]["submodule_commit"])
            self.assertIsNone(deps_info["sil_kit"]["tag"])

            # Replacing with a real separate-git-dir submodule inside the linked worktree succeeds.
            (silkit_dir / ".git").unlink()
            submod_gitdir = main_repo / ".git" / "worktrees" / "linked_wt" / "modules" / "external" / "sil-kit"
            silkit_sha = self._init_repo_with_commit(
                silkit_dir, "CMakeLists.txt", "v5.0.8-wt-submod", separate_git_dir=submod_gitdir
            )
            self.assertNotEqual(main_sha, silkit_sha)
            _, deps_info2 = bv_prov._collect_repo_and_dependency_provenance(
                {"vehicle_sil": "0.4.0", "features": []},
                {},
                root=wt_dir,
            )
            self.assertEqual(deps_info2["sil_kit"]["submodule_commit"], silkit_sha)
            self.assertEqual(deps_info2["sil_kit"]["tag"], "v5.0.8-wt-submod")


class TestWindowsMsysGitPathNormalization(unittest.TestCase):
    @staticmethod
    def _to_msys_path(path: Path) -> str:
        text = path.as_posix()
        if len(text) >= 2 and text[1] == ":":
            return f"/{text[0].lower()}{text[2:]}"
        return text

    def test_msys_to_windows_path_rewrites_drive_paths_only(self):
        self.assertEqual(bv_prov._msys_to_windows_path("/c"), "C:/")
        self.assertEqual(bv_prov._msys_to_windows_path("/c/"), "C:/")
        self.assertEqual(bv_prov._msys_to_windows_path("/c/Users/runneradmin/repo"), "C:/Users/runneradmin/repo")
        self.assertEqual(bv_prov._msys_to_windows_path("/d/a/vehicle-sil/external/sil-kit"), "D:/a/vehicle-sil/external/sil-kit")
        self.assertEqual(bv_prov._msys_to_windows_path("C:/Users/dev/repo"), "C:/Users/dev/repo")
        self.assertEqual(bv_prov._msys_to_windows_path(".git"), ".git")
        # Non-drive POSIX paths and UNC paths must stay untouched.
        self.assertEqual(bv_prov._msys_to_windows_path("/usr/bin/git"), "/usr/bin/git")
        self.assertEqual(bv_prov._msys_to_windows_path("//server/share/repo"), "//server/share/repo")

    def test_normalize_git_path_converts_msys_drive_and_cygpath_virtual_mounts_when_windows(self):
        with tempfile.TemporaryDirectory() as tmp:
            if os.name == "nt":
                base = Path(tmp).resolve()
            else:
                base = Path("D:/a/vehicle-sil")
            cwd = base / "external" / "sil-kit"
            msys_cwd = self._to_msys_path(cwd)
            msys_root = f"/{base.as_posix()[0].lower()}"
            drive_root_str = f"{base.as_posix()[0].upper()}:/"
            drive_root = Path(drive_root_str) if os.name == "nt" else PureWindowsPath(drive_root_str)

            with (
                mock.patch.object(bv_prov.os, "name", "nt"),
                mock.patch.object(bv_prov, "_cygpath_to_windows", return_value=None),
            ):
                self.assertEqual(
                    bv_prov._path_compare_key(bv_prov._normalize_git_path(msys_cwd, cwd)),
                    bv_prov._path_compare_key(cwd),
                )
                self.assertEqual(
                    bv_prov._path_compare_key(bv_prov._normalize_git_path(msys_cwd.swapcase(), cwd)),
                    bv_prov._path_compare_key(cwd),
                )
                self.assertEqual(
                    bv_prov._path_compare_key(bv_prov._normalize_git_path(msys_root, cwd)),
                    bv_prov._path_compare_key(drive_root),
                )
                self.assertEqual(
                    bv_prov._path_compare_key(bv_prov._normalize_git_path(f"{msys_root}/", cwd)),
                    bv_prov._path_compare_key(drive_root),
                )
                self.assertEqual(
                    bv_prov._path_compare_key(bv_prov._normalize_git_path(".git", cwd)),
                    bv_prov._path_compare_key(cwd / ".git"),
                )
                self.assertEqual(
                    bv_prov._path_compare_key(bv_prov._normalize_git_path("../../.git/modules/external/sil-kit", cwd)),
                    bv_prov._path_compare_key(base / ".git" / "modules" / "external" / "sil-kit"),
                )

            # MSYS2 virtual mounts (/tmp/..., /home/...) are resolved via cygpath -w when available.
            win_tmp_target = base / "repo" / ".git"
            win_home_target = base / "home-repo" / ".git"

            def fake_cygpath(raw: str) -> str | None:
                if raw == "/tmp/tmp123/repo/.git":
                    return str(win_tmp_target)
                if raw == "/home/runner/repo/.git":
                    return str(win_home_target)
                return None

            with (
                mock.patch.object(bv_prov.os, "name", "nt"),
                mock.patch.object(bv_prov, "_cygpath_to_windows", side_effect=fake_cygpath),
            ):
                self.assertEqual(
                    bv_prov._path_compare_key(bv_prov._normalize_git_path("/tmp/tmp123/repo/.git", cwd)),
                    bv_prov._path_compare_key(win_tmp_target),
                )
                self.assertEqual(
                    bv_prov._path_compare_key(bv_prov._normalize_git_path("/home/runner/repo/.git", cwd)),
                    bv_prov._path_compare_key(win_home_target),
                )

    def test_collect_dependency_provenance_handles_msys_tmp_and_drive_paths_under_mocked_nt(self):
        with tempfile.TemporaryDirectory() as tmp:
            if os.name == "nt":
                parent = Path(tmp).resolve() / "repo"
                silkit = parent / "external" / "sil-kit"
                (silkit / ".git").mkdir(parents=True)
            else:
                parent = Path("C:/Users/runneradmin/AppData/Local/Temp/tmp999/repo")
                silkit = parent / "external" / "sil-kit"

            parent_sha = "1" * 40
            silkit_sha = "2" * 40
            msys_tmp_parent_git = "/tmp/tmp999/repo/.git"
            msys_tmp_silkit_git = "/tmp/tmp999/repo/.git/modules/external/sil-kit"

            def fake_cygpath(raw: str) -> str | None:
                if raw.lower() == msys_tmp_parent_git:
                    return str(parent / ".git")
                if raw.lower() == msys_tmp_silkit_git:
                    return str(parent / ".git" / "modules" / "external" / "sil-kit")
                return None

            def fake_git_output(args, cwd=None):
                if cwd == parent:
                    if args == ["rev-parse", "HEAD"]:
                        return parent_sha
                    if args in (["rev-parse", "--git-dir"], ["rev-parse", "--git-common-dir"]):
                        return msys_tmp_parent_git
                if cwd == silkit:
                    if args == ["rev-parse", "--show-prefix"]:
                        return ""
                    if args in (["rev-parse", "--git-dir"], ["rev-parse", "--git-common-dir"]):
                        return msys_tmp_silkit_git
                    if args == ["rev-parse", "HEAD"]:
                        return silkit_sha
                    if args == ["describe", "--tags", "--exact-match"]:
                        return "v5.0.8"
                return None

            orig_exists = Path.exists

            def fake_exists(self_path):
                if self_path == silkit / ".git":
                    return True
                return orig_exists(self_path)

            with (
                mock.patch.object(bv_prov.os, "name", "nt"),
                mock.patch.object(bv_prov, "_cygpath_to_windows", side_effect=fake_cygpath),
                mock.patch.object(bv_prov, "_git_output", side_effect=fake_git_output),
                mock.patch.object(bv_prov.subprocess, "run", return_value=types.SimpleNamespace(returncode=0)),
                mock.patch.object(Path, "exists", fake_exists),
            ):
                repo_info, deps_info = bv_prov._collect_repo_and_dependency_provenance(
                    {"vehicle_sil": "0.4.0", "features": []},
                    {},
                    root=parent,
                )

            self.assertEqual(repo_info["git_commit"], parent_sha)
            self.assertEqual(deps_info["sil_kit"]["submodule_commit"], silkit_sha)
            self.assertEqual(deps_info["sil_kit"]["tag"], "v5.0.8")

            # Non-empty --show-prefix (git climbed to parent) must be rejected.
            def fake_git_output_climbed(args, cwd=None):
                if cwd == silkit and args == ["rev-parse", "--show-prefix"]:
                    return "external/sil-kit/"
                return fake_git_output(args, cwd=cwd)

            with (
                mock.patch.object(bv_prov.os, "name", "nt"),
                mock.patch.object(bv_prov, "_cygpath_to_windows", side_effect=fake_cygpath),
                mock.patch.object(bv_prov, "_git_output", side_effect=fake_git_output_climbed),
                mock.patch.object(bv_prov.subprocess, "run", return_value=types.SimpleNamespace(returncode=0)),
                mock.patch.object(Path, "exists", fake_exists),
            ):
                _, deps_info_climbed = bv_prov._collect_repo_and_dependency_provenance(
                    {"vehicle_sil": "0.4.0", "features": []},
                    {},
                    root=parent,
                )
            self.assertIsNone(deps_info_climbed["sil_kit"]["submodule_commit"])
            self.assertIsNone(deps_info_climbed["sil_kit"]["tag"])

            # Degenerate MSYS /tmp gitdir pointing back to parent .git (even with differing case) must be rejected.
            def fake_git_output_parent_leak(args, cwd=None):
                if cwd == silkit and args in (["rev-parse", "--git-dir"], ["rev-parse", "--git-common-dir"]):
                    return msys_tmp_parent_git.swapcase()
                return fake_git_output(args, cwd=cwd)

            with (
                mock.patch.object(bv_prov.os, "name", "nt"),
                mock.patch.object(bv_prov, "_cygpath_to_windows", side_effect=fake_cygpath),
                mock.patch.object(bv_prov, "_git_output", side_effect=fake_git_output_parent_leak),
                mock.patch.object(bv_prov.subprocess, "run", return_value=types.SimpleNamespace(returncode=0)),
                mock.patch.object(Path, "exists", fake_exists),
            ):
                _, deps_info_leak = bv_prov._collect_repo_and_dependency_provenance(
                    {"vehicle_sil": "0.4.0", "features": []},
                    {},
                    root=parent,
                )
            self.assertIsNone(deps_info_leak["sil_kit"]["submodule_commit"])
            self.assertIsNone(deps_info_leak["sil_kit"]["tag"])

            # When cygpath is unavailable on Windows and git prints an unmapped MSYS virtual path (/tmp/...),
            # normalization must fail closed rather than fabricating C:\tmp\... and leaking parent HEAD/tag.
            def fake_git_rel_parent_abs_silkit(args, cwd=None):
                if cwd == parent:
                    if args == ["rev-parse", "HEAD"]:
                        return parent_sha
                    if args in (["rev-parse", "--git-dir"], ["rev-parse", "--git-common-dir"]):
                        return ".git"
                if cwd == silkit:
                    if args == ["rev-parse", "--show-prefix"]:
                        return ""
                    if args in (["rev-parse", "--git-dir"], ["rev-parse", "--git-common-dir"]):
                        return "/tmp/tmp999/repo/.git"
                    if args == ["rev-parse", "HEAD"]:
                        return parent_sha
                    if args == ["describe", "--tags", "--exact-match"]:
                        return "v0.4.0-parent-leaked"
                return None

            with (
                mock.patch.object(bv_prov.os, "name", "nt"),
                mock.patch.object(bv_prov, "_cygpath_to_windows", return_value=None),
                mock.patch.object(bv_prov, "_git_output", side_effect=fake_git_rel_parent_abs_silkit),
                mock.patch.object(bv_prov.subprocess, "run", return_value=types.SimpleNamespace(returncode=0)),
                mock.patch.object(Path, "exists", fake_exists),
            ):
                _, deps_info_nocyg = bv_prov._collect_repo_and_dependency_provenance(
                    {"vehicle_sil": "0.4.0", "features": []},
                    {},
                    root=parent,
                )
            self.assertIsNone(deps_info_nocyg["sil_kit"]["submodule_commit"])
            self.assertIsNone(deps_info_nocyg["sil_kit"]["tag"])

            self.assertEqual(bv_prov._msys_to_windows_path("/cygdrive/c/Users/dev/repo"), "C:/Users/dev/repo")

    @unittest.skipUnless(shutil.which("git"), "git executable is required")
    def test_git_ceiling_directories_env_does_not_leak_ancestor_repo_into_silkit(self):
        with tempfile.TemporaryDirectory() as tmp:
            mono = Path(tmp) / "monorepo"
            TestDependencyProvenance()._init_repo_with_commit(mono, "top.txt", "v9.9.9-monorepo")
            vsil = mono / "subprojects" / "vehicle-sil"
            silkit = vsil / "external" / "sil-kit"
            silkit.mkdir(parents=True)
            (silkit / ".git").write_text(f"gitdir: {(mono / '.git').as_posix()}\n", encoding="utf-8")

            with mock.patch.dict(os.environ, {"GIT_CEILING_DIRECTORIES": str(mono / "subprojects")}):
                _, deps_info = bv_prov._collect_repo_and_dependency_provenance(
                    {"vehicle_sil": "0.4.0", "features": []},
                    {},
                    root=vsil,
                )
            self.assertIsNone(deps_info["sil_kit"]["submodule_commit"])
            self.assertIsNone(deps_info["sil_kit"]["tag"])


class TestAlignmentValidation(unittest.TestCase):
    def test_canonical_aligned_passes(self):
        cases = bv_cases.resolve_cases("canonical")
        bv_cases.validate_window_alignment(cases, warmup_ms=200, measure_ms=20000)
        bv_cases.validate_window_alignment(cases, warmup_ms=50, measure_ms=200)
        bv_cases.validate_window_alignment(cases, warmup_ms=0, measure_ms=10)

    def test_unaligned_warmup_or_measure_raises_usage_error(self):
        cases = bv_cases.resolve_cases("canonical")
        with self.assertRaises(bv_cases.UsageError):
            bv_cases.validate_window_alignment(cases, warmup_ms=55, measure_ms=200)
        with self.assertRaises(bv_cases.UsageError):
            bv_cases.validate_window_alignment(cases, warmup_ms=50, measure_ms=205)
        with self.assertRaises(bv_cases.UsageError):
            bv_cases.validate_window_alignment(cases, warmup_ms=-10, measure_ms=200)
        with self.assertRaises(bv_cases.UsageError):
            bv_cases.validate_window_alignment(cases, warmup_ms=0, measure_ms=0)

    def test_cli_exits_2_on_unaligned_args(self):
        rc = BV_CLI.main(["--warmup-ms", "55", "--measure-ms", "200"])
        self.assertEqual(rc, 2)


class TestCausalTraceVerifier(unittest.TestCase):
    def test_valid_canonical_cases_including_case_c_rx_at_w_plus_m(self):
        for cid in bv_cases.CANONICAL_CASE_IDS:
            case = bv_cases.ALL_CASES[cid]
            summaries, traces = _synthesize_valid_traces(case, warmup_ms=50, measure_ms=200)
            res = bv_verify.verify_iteration_traces(case, 50, 200, summaries, traces)
            if cid == "case_a_1ecu_1ms":
                self.assertEqual(res["tx_total"], 25)
                self.assertEqual(res["rx_total"], 0)
            else:
                self.assertEqual(res["tx_total"], 125)
                self.assertEqual(res["rx_total"], 500)
                self.assertEqual(res["comm_events_verified"], 625)
            if cid == "case_c_5ecu_mixed":
                # Verify ecu0 specifically has the 4 boundary frames arriving at rx_ms == W + M == 250.
                ecu0_boundary = [
                    ev for ev in traces["ecu0"] if ev.direction == "R" and ev.rx_ms == 250
                ]
                self.assertEqual(len(ecu0_boundary), 4)

    def test_injected_faults_fail_verifier(self):
        case = bv_cases.ALL_CASES["case_c_5ecu_mixed"]
        base_summaries, base_traces = _synthesize_valid_traces(case, warmup_ms=50, measure_ms=200)

        # 1. Off-by-1 ms rx_ms.
        s, t = copy.deepcopy(base_summaries), copy.deepcopy(base_traces)
        for i, ev in enumerate(t["ecu1"]):
            if ev.direction == "R":
                t["ecu1"][i] = dataclasses.replace(ev, rx_ms=ev.rx_ms + 1)
                break
        with self.assertRaises(bv_cases.VerificationError):
            bv_verify.verify_iteration_traces(case, 50, 200, s, t)

        # 2. Missing boundary frame at rx_ms == W + M (250) on ecu0.
        s, t = copy.deepcopy(base_summaries), copy.deepcopy(base_traces)
        t["ecu0"] = [ev for ev in t["ecu0"] if not (ev.direction == "R" and ev.rx_ms == 250)]
        s["ecu0"]["rx_total"] -= 4
        s["ecu0"]["rx_in_window"] -= 4
        with self.assertRaises(bv_cases.VerificationError):
            bv_verify.verify_iteration_traces(case, 50, 200, s, t)

        # 3. Extra TX at tx_ms == W + M (250).
        s, t = copy.deepcopy(base_summaries), copy.deepcopy(base_traces)
        t["ecu0"].append(
            bv_cases.TraceEvent("T", 250, None, 0x100, 25, _make_payload_hex(0, 0, 25))
        )
        with self.assertRaises(bv_cases.VerificationError):
            bv_verify.verify_iteration_traces(case, 50, 200, s, t)

        # 4. Duplicate RX frame.
        s, t = copy.deepcopy(base_summaries), copy.deepcopy(base_traces)
        first_rx = next(ev for ev in t["ecu1"] if ev.direction == "R")
        t["ecu1"].append(first_rx)
        with self.assertRaises(bv_cases.VerificationError):
            bv_verify.verify_iteration_traces(case, 50, 200, s, t)

        # 5. Corrupted payload on receiver.
        s, t = copy.deepcopy(base_summaries), copy.deepcopy(base_traces)
        for i, ev in enumerate(t["ecu2"]):
            if ev.direction == "R":
                t["ecu2"][i] = dataclasses.replace(ev, payload_hex="deadbeef00000000")
                break
        with self.assertRaises(bv_cases.VerificationError):
            bv_verify.verify_iteration_traces(case, 50, 200, s, t)

        # 6. Wrong window_steps.
        s, t = copy.deepcopy(base_summaries), copy.deepcopy(base_traces)
        s["ecu0"]["window_steps"] -= 1
        with self.assertRaises(bv_cases.VerificationError):
            bv_verify.verify_iteration_traces(case, 50, 200, s, t)

        # 7. Non-zero CAN drop counter.
        s, t = copy.deepcopy(base_summaries), copy.deepcopy(base_traces)
        s["ecu1"]["can_stats"]["receive_overflows"] = 1
        with self.assertRaises(bv_cases.VerificationError):
            bv_verify.verify_iteration_traces(case, 50, 200, s, t)

        # 8. Missing can_stats or frames_sent / frames_received mismatch.
        s, t = copy.deepcopy(base_summaries), copy.deepcopy(base_traces)
        del s["ecu1"]["can_stats"]
        with self.assertRaises(bv_cases.VerificationError):
            bv_verify.verify_iteration_traces(case, 50, 200, s, t)

        s, t = copy.deepcopy(base_summaries), copy.deepcopy(base_traces)
        s["ecu0"]["can_stats"]["frames_sent"] += 1
        with self.assertRaises(bv_cases.VerificationError):
            bv_verify.verify_iteration_traces(case, 50, 200, s, t)

        s, t = copy.deepcopy(base_summaries), copy.deepcopy(base_traces)
        s["ecu0"]["can_stats"]["frames_received"] += 5
        with self.assertRaises(bv_cases.VerificationError):
            bv_verify.verify_iteration_traces(case, 50, 200, s, t)

        # 9. Reversed/reordered RX trace in comm.tsv must fail!
        s, t = copy.deepcopy(base_summaries), copy.deepcopy(base_traces)
        tx_only = [ev for ev in t["ecu0"] if ev.direction == "T"]
        rx_only = [ev for ev in t["ecu0"] if ev.direction == "R"]
        t["ecu0"] = [*tx_only, *reversed(rx_only)]
        with self.assertRaises(bv_cases.VerificationError):
            bv_verify.verify_iteration_traces(case, 50, 200, s, t)

        # 10. Non-integer-ms CAN RX timestamp detected.
        s, t = copy.deepcopy(base_summaries), copy.deepcopy(base_traces)
        s["ecu0"]["sub_ms_rx_timestamps"] = 1
        with self.assertRaises(bv_cases.VerificationError):
            bv_verify.verify_iteration_traces(case, 50, 200, s, t)

        # 11. Malformed non-hex payload raises VerificationError (not ValueError).
        s, t = copy.deepcopy(base_summaries), copy.deepcopy(base_traces)
        for i, ev in enumerate(t["ecu0"]):
            if ev.direction == "T":
                t["ecu0"][i] = dataclasses.replace(ev, payload_hex="zzzzzzzzzzzzzzzz")
                break
        with self.assertRaises(bv_cases.VerificationError):
            bv_verify.verify_iteration_traces(case, 50, 200, s, t)

    def test_multi_frame_seq_wrap_canonical_order_passes(self):
        # Regression for asymmetric sort-key bug when can_frames > 1 crosses uint16 seq wrap (65535 -> 0).
        case = bv_cases.CaseSpec(
            case_id="multi_frame_wrap",
            description="2 ECUs with 3 frames/slot crossing seq wrap",
            ecus=(
                bv_cases.EcuSpec(ecu_id=0, name="ecu0", step_ms=1, can_period_ms=10, can_offset_ms=0, can_frames=3),
                bv_cases.EcuSpec(ecu_id=1, name="ecu1", step_ms=1, can_period_ms=10, can_offset_ms=1, can_frames=3),
            ),
        )
        # Force payload_u64_le ordering to differ from hex-string / seq order by varying high bytes.
        tx0 = [
            bv_cases.TraceEvent("T", 0, None, 0x100, 0, _make_payload_hex(0, 0, 0, word=0xFF000000)),
            bv_cases.TraceEvent("T", 0, None, 0x100, 1, _make_payload_hex(0, 1, 1, word=0x01000000)),
            bv_cases.TraceEvent("T", 0, None, 0x100, 2, _make_payload_hex(0, 2, 2, word=0x00000000)),
        ]
        tx1 = [
            bv_cases.TraceEvent("T", 1, None, 0x101, 0, _make_payload_hex(1, 0, 0, word=0x22)),
            bv_cases.TraceEvent("T", 1, None, 0x101, 1, _make_payload_hex(1, 1, 1, word=0x22)),
            bv_cases.TraceEvent("T", 1, None, 0x101, 2, _make_payload_hex(1, 2, 2, word=0x22)),
        ]
        rx0 = sorted(
            [bv_cases.TraceEvent("R", e.tx_ms, e.tx_ms + 1, e.can_id, e.seq, e.payload_hex) for e in tx1],
            key=lambda ev: (ev.rx_ms, ev.tx_ms, ev.can_id, bv_verify._payload_u64_le(ev.payload_hex, "ecu0")),
        )
        rx1 = sorted(
            [bv_cases.TraceEvent("R", e.tx_ms, e.tx_ms + 1, e.can_id, e.seq, e.payload_hex) for e in tx0],
            key=lambda ev: (ev.rx_ms, ev.tx_ms, ev.can_id, bv_verify._payload_u64_le(ev.payload_hex, "ecu1")),
        )
        summaries, _ = _synthesize_valid_traces(case, warmup_ms=0, measure_ms=10)
        traces = {"ecu0": [*tx0, *rx0], "ecu1": [*tx1, *rx1]}
        bv_verify.verify_iteration_traces(case, 0, 10, summaries, traces)


class TestBoundaryGuardsAndSummary(unittest.TestCase):
    def test_paused_or_paced_run_is_rejected(self):
        case = bv_cases.ALL_CASES["case_a_1ecu_1ms"]
        good_report = {
            "result": "passed",
            "findings": [],
            "timing": {"sim_ms": 260, "time_step_ms": 1, "wall_ms": 15, "paused_ms": 0, "paced_steps": 0},
            "participants": [{"name": "ecu0", "exit_code": 0, "control_link": {"state": "connected", "late_messages": 0}}],
        }
        bv_verify.validate_launcher_report(case, good_report, 260, 1)

        paused = copy.deepcopy(good_report)
        paused["timing"]["paused_ms"] = 10
        with self.assertRaises(bv_cases.VerificationError):
            bv_verify.validate_launcher_report(case, paused, 260, 1)

        paced = copy.deepcopy(good_report)
        paced["timing"]["paced_steps"] = 1
        with self.assertRaises(bv_cases.VerificationError):
            bv_verify.validate_launcher_report(case, paced, 260, 1)

        # Extra unexpected participant (e.g. NetworkSimulator) must be rejected.
        extra = copy.deepcopy(good_report)
        extra["participants"].append({"name": "NetworkSimulator", "exit_code": 0, "control_link": {"state": "connected", "late_messages": 0}})
        with self.assertRaises(bv_cases.VerificationError):
            bv_verify.validate_launcher_report(case, extra, 260, 1)

        # Missing required keys (no silent 0 default) must be rejected.
        for missing_key in ("paused_ms", "paced_steps"):
            missing = copy.deepcopy(good_report)
            del missing["timing"][missing_key]
            with self.assertRaises(bv_cases.VerificationError):
                bv_verify.validate_launcher_report(case, missing, 260, 1)

        missing_late = copy.deepcopy(good_report)
        del missing_late["participants"][0]["control_link"]["late_messages"]
        with self.assertRaises(bv_cases.VerificationError):
            bv_verify.validate_launcher_report(case, missing_late, 260, 1)

    def test_warmup_excluded_from_summary_and_sha_mismatch_rejected(self):
        case = bv_cases.ALL_CASES["case_a_1ecu_1ms"]
        summaries, _ = _synthesize_valid_traces(case, 50, 200)

        def make_iter(phase: str, idx: int, wall_ms: float, sha: str) -> dict:
            return {
                "index": idx,
                "phase": phase,
                "steady_state": {
                    "wall_ns": int(wall_ms * 1e6),
                    "wall_ms": wall_ms,
                    "window_skew_ns": 0,
                    "virtual_to_realtime_ratio": round(200.0 / wall_ms, 3),
                    "completed_steps": {"controller_window_steps": 200, "ecu_window_steps_total": 200, "ecu_window_steps_by_participant": {"ecu0": 200}},
                    "app_messages": {"tx_in_window": 20, "rx_in_window": 0, "tx_total": 25, "rx_total": 0, "tx_dropped": 0, "rx_dropped": 0},
                },
                "non_steady_state": {"total_process_wall_ms": wall_ms + 20, "launcher_run_wall_ms": wall_ms + 2, "setup_and_shutdown_wall_ms": 18.0, "paused_ms": 0},
                "process_cpu": {
                    "ecu_steady_state": {"status": "available", "reason": None, "interval": "steady_state_window", "window_sim_ms": [50, 250], "target_processes": ["ecu0"], "excludes": ["vehicle_sil_launch"], "user_ms": 3.0, "sys_ms": 1.0, "total_ms": 4.0, "per_process": [{"name": "ecu0", "status": "available", "reason": None, "user_ms": 3.0, "sys_ms": 1.0, "total_ms": 4.0}]},
                    "launcher_tree_total": {"status": "available", "reason": None, "interval": "full_process_lifetime", "includes_non_steady_state": True, "target_processes": ["vehicle_sil_launch", "<reaped_children>"], "user_ms": 5.0, "sys_ms": 2.0, "total_ms": 7.0, "max_rss_kb": 10000},
                },
                "control_transport_metrics": {"status": "not_requested", "unavailable_reason": None, "source": None, "counters": None},
                "determinism": {"verified": True, "output_sha256": sha, "comm_trace_sha256": "b" * 64, "comm_events_verified": 25},
                "environment_noise": {"waited_s": 0.0, "others_before": [], "others_after": [], "load1_before": 0.1, "load1_after": 0.1},
            }

        sha = "a" * 64
        # Huge warm-up wall_ms (999.0) must NOT contaminate summary median!
        report = bv_report.build_case_report(
            case,
            50,
            200,
            10,
            warmup_records=[make_iter("warmup", 0, 999.0, sha)],
            measured_records=[make_iter("measured", 0, 10.0, sha), make_iter("measured", 1, 12.0, sha)],
            last_ecu_summaries=summaries,
        )
        self.assertEqual(report["summary"]["iteration_count"], 2)
        self.assertEqual(report["summary"]["steady_state_wall_ms"]["median"], 11.0)
        self.assertEqual(report["summary"]["steady_state_wall_ms"]["max"], 12.0)

        # Cross-iteration SHA mismatch must raise VerificationError.
        with self.assertRaises(bv_cases.VerificationError):
            bv_report.build_case_report(
                case,
                50,
                200,
                10,
                warmup_records=[make_iter("warmup", 0, 10.0, sha)],
                measured_records=[make_iter("measured", 0, 10.0, "c" * 64)],
                last_ecu_summaries=summaries,
            )


class TestCrossPlatformProcessCpu(unittest.TestCase):
    def test_posix_direct_wait4_and_darwin_maxrss_division(self):
        fake_ru = types.SimpleNamespace(ru_utime=0.125, ru_stime=0.025, ru_maxrss=10 * 1024 * 1024)

        class FakePopen:
            def __init__(self, *args, **kwargs):
                self.pid = 4242
                self.returncode = None

            def wait(self):
                raise AssertionError("Popen.wait() must not be called before os.wait4()")

        with tempfile.TemporaryDirectory() as tmp:
            tdir = Path(tmp)
            with (
                mock.patch.object(bv_runner.subprocess, "Popen", FakePopen),
                mock.patch.object(bv_runner.os, "name", "posix"),
                mock.patch.object(bv_runner.os, "wait4", return_value=(4242, 0, fake_ru), create=True) as mock_w4,
                mock.patch.object(bv_runner.os, "waitstatus_to_exitcode", return_value=0, create=True),
                mock.patch.object(bv_runner.sys, "platform", "darwin"),
            ):
                rc, _wall, cpu = bv_runner.run_launcher_with_rusage(
                    ["fake"], tdir, tdir / "out.json", tdir / "err.log"
                )
            mock_w4.assert_called_once_with(4242, 0)
            self.assertEqual(rc, 0)
            self.assertEqual(cpu["status"], "available")
            self.assertIsNone(cpu["reason"])
            self.assertEqual(cpu["user_ms"], 125.0)
            self.assertEqual(cpu["sys_ms"], 25.0)
            self.assertEqual(cpu["total_ms"], 150.0)
            # Darwin ru_maxrss is in bytes -> divided by 1024 to KiB.
            self.assertEqual(cpu["max_rss_kb"], 10240)

    def test_windows_os_name_nt_records_unavailable_and_null_never_zero(self):
        class FakePopen:
            def __init__(self, *args, **kwargs):
                self.pid = 777
                self.returncode = None

            def wait(self):
                self.returncode = 0
                return 0

        with tempfile.TemporaryDirectory() as tmp:
            tdir = Path(tmp)
            with (
                mock.patch.object(bv_runner.subprocess, "Popen", FakePopen),
                mock.patch.object(bv_runner.os, "name", "nt"),
            ):
                rc, _wall, cpu = bv_runner.run_launcher_with_rusage(
                    ["fake"], tdir, tdir / "out.json", tdir / "err.log"
                )
            self.assertEqual(rc, 0)
            self.assertEqual(cpu["status"], "unavailable")
            self.assertIsInstance(cpu["reason"], str)
            self.assertIsNone(cpu["user_ms"])
            self.assertIsNone(cpu["sys_ms"])
            self.assertIsNone(cpu["total_ms"])
            self.assertIsNone(cpu["max_rss_kb"])

    def test_keyboard_interrupt_during_wait4_cleans_up_process_group(self):
        class FakePopen:
            def __init__(self, *args, **kwargs):
                self.pid = 9999
                self.returncode = None

        with tempfile.TemporaryDirectory() as tmp:
            tdir = Path(tmp)
            with (
                mock.patch.object(bv_runner.subprocess, "Popen", FakePopen),
                mock.patch.object(bv_runner.os, "name", "posix"),
                mock.patch.object(bv_runner.os, "wait4", side_effect=KeyboardInterrupt, create=True),
                mock.patch.object(bv_runner.verify_common, "stop_group") as mock_stop,
            ):
                with self.assertRaises(KeyboardInterrupt):
                    bv_runner.run_launcher_with_rusage(
                        ["fake"], tdir, tdir / "out.json", tdir / "err.log"
                    )
            mock_stop.assert_called_once()

    def test_schema_ref_cross_drive_value_error_falls_back(self):
        with mock.patch.object(bv_report.os.path, "relpath", side_effect=ValueError("different mounts")):
            ref = bv_report.schema_ref_for_output(Path("/other/drive/report.json"))
        self.assertTrue(ref.endswith("schema/benchmark-report.schema.json"))


class TestControlMetricsIntegration(unittest.TestCase):
    def test_feature_detection(self):
        self.assertTrue(bv_verify.launcher_supports_control_metrics({"features": ["control-metrics"], "formats": {"control_metrics": 1}}))
        self.assertFalse(bv_verify.launcher_supports_control_metrics({"features": ["control-server"], "formats": {"run": 2}}))

    def test_valid_available_and_all_unavailable_reasons_including_stopped_before_setup(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "cm.json"
            good = {
                "vehicle_sil_control_metrics": 1,
                "status": "available",
                "unavailable_reason": None,
                "source": {
                    "transport": "silkit",
                    "collector": "HubTransport::stats",
                    "scope": "cumulative_hub_transport_lifetime",
                    "collection_point": "before_transport_close",
                },
                "counters": {
                    "messages": 100,
                    "bytes": 12000,
                    "handler_calls": 110,
                    "handler_time_ns": 500000,
                    "max_handler_time_ns": 12000,
                    "hellos": 5,
                    "last_words": 5,
                    "late_messages": 0,
                    "undecodable": 0,
                    "unknown": 0,
                    "refused_hellos": 0,
                },
            }
            p.write_text(json.dumps(good), encoding="utf-8")
            parsed = bv_verify.parse_and_validate_control_metrics(p, require_available=True)
            self.assertEqual(parsed["status"], "available")
            self.assertEqual(parsed["counters"]["handler_time_ns"], 500000)

            for reason in bv_cases.ISSUE1_UNAVAILABLE_REASONS:
                unavail = {
                    "vehicle_sil_control_metrics": 1,
                    "status": "unavailable",
                    "unavailable_reason": reason,
                    "source": {
                        "transport": "silkit",
                        "collector": "HubTransport::stats",
                        "scope": "cumulative_hub_transport_lifetime",
                        "collection_point": None,
                    },
                    "counters": None,
                }
                p.write_text(json.dumps(unavail), encoding="utf-8")
                res = bv_verify.parse_and_validate_control_metrics(p, require_available=False)
                self.assertEqual(res["status"], "unavailable")
                self.assertEqual(res["unavailable_reason"], reason)
                self.assertIsNone(res["counters"])
                with self.assertRaises(bv_cases.VerificationError):
                    bv_verify.parse_and_validate_control_metrics(p, require_available=True)

            # Invariant violation: max_handler_time_ns > handler_time_ns.
            bad = copy.deepcopy(good)
            bad["counters"]["max_handler_time_ns"] = 600000
            p.write_text(json.dumps(bad), encoding="utf-8")
            with self.assertRaises(bv_cases.VerificationError):
                bv_verify.parse_and_validate_control_metrics(p, require_available=True)

            # Invariant violation: late_messages > 0.
            bad2 = copy.deepcopy(good)
            bad2["counters"]["late_messages"] = 1
            p.write_text(json.dumps(bad2), encoding="utf-8")
            with self.assertRaises(bv_cases.VerificationError):
                bv_verify.parse_and_validate_control_metrics(p, require_available=True)


class BenchmarkVtimeModularizationTest(unittest.TestCase):
    def test_direct_submodule_imports_have_no_proxy_context_layer(self) -> None:
        import _benchmark_vtime

        self.assertFalse(hasattr(_benchmark_vtime, "ModuleContext"))
        self.assertFalse(hasattr(_benchmark_vtime, "bind_context"))
        self.assertFalse(hasattr(_benchmark_vtime, "default_runtime"))
        self.assertEqual([c.case_id for c in bv_cases.resolve_cases("canonical")], list(bv_cases.CANONICAL_CASE_IDS))
        parsed = bv_flags.parse_flag_tokens(["-O2", "-O3", "-DNDEBUG"])
        self.assertEqual(parsed["effective_opt_level"], "-O3")
        self.assertTrue(parsed["ndebug"])
        summary = bv_report.summarize_with_iqr([10.0, 20.0, 30.0])
        self.assertEqual(summary["median"], 20.0)
        self.assertTrue(
            bv_verify.launcher_supports_control_metrics({"features": ["control-metrics"], "formats": {"control_metrics": 1}})
        )
        with tempfile.TemporaryDirectory() as tmp:
            fake_root = Path(tmp) / "fake-root"
            with mock.patch.object(bv_cases, "ROOT", fake_root):
                ref = bv_report.schema_ref_for_output(fake_root / "build" / "logs" / "out.json")
            self.assertEqual(ref, "../../schema/benchmark-report.schema.json")


# Needed for dataclasses.replace in trace fault tests.
import dataclasses  # noqa: E402

if __name__ == "__main__":
    unittest.main(verbosity=2)
