# SPDX-License-Identifier: MIT
"""Unit tests for scripts/benchmark-vtime.py (Python 3.11+ standard library only).

Covers compile_commands.json/CMakeCache flag extraction (quoting, response files, chdir/shell wrappers,
ambiguity, MSYS2/Windows path semantics), git dependency provenance, window alignment, causal CAN trace
verification, boundary guards, cross-platform process CPU collection, and control metrics validation.
"""

from __future__ import annotations

import copy
import dataclasses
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

LAUNCH_TU = "tools/launch/main.cpp"
CORE_TU = "libs/core/src/participant_runtime.cpp"
BENCH_TU = "tools/bench_ecu/main.cpp"


def _cc_entry(directory: str, rel: str, *, cmd: object = None, args: object = None, win: bool = False) -> dict:
    sep = "\\" if win else "/"
    entry: dict = {"directory": directory, "file": f"{directory}{sep}{rel.replace('/', sep)}"}
    if args is not None:
        entry["arguments"] = args
    else:
        entry["command"] = cmd
    return entry


def _write_cc(
    bdir: Path,
    launch_cmd: str,
    core_cmd: str = "/usr/bin/g++ -O3 -DNDEBUG -c participant_runtime.cpp",
    bench_cmd: str = "/usr/bin/g++ -O3 -DNDEBUG -c main.cpp",
    *,
    extra: list[dict] | None = None,
    win: bool = False,
) -> None:
    tmp = str(bdir)
    entries = [
        _cc_entry(tmp, LAUNCH_TU, cmd=launch_cmd, win=win),
        _cc_entry(tmp, CORE_TU, cmd=core_cmd, win=win),
        _cc_entry(tmp, BENCH_TU, cmd=bench_cmd, win=win),
        *(extra or []),
    ]
    (bdir / "compile_commands.json").write_text(json.dumps(entries), encoding="utf-8")


def _extract(bdir: Path, bench_info: dict | None = None, *, is_windows: bool = False, banner: object = "g++ (GCC) 14.2.0", **kwargs):
    patch_kw = {"side_effect": banner} if callable(banner) else {"return_value": banner}
    with mock.patch.object(bv_flags, "_compiler_banner", **patch_kw):
        return bv_prov.extract_build_provenance(bdir, bench_info, is_windows=is_windows, **kwargs)


def _make_payload_hex(ecu_id: int, frame_idx: int, seq: int, word: int = 0x11223344) -> str:
    return bytes([
        ecu_id & 0xFF, frame_idx & 0xFF, seq & 0xFF, (seq >> 8) & 0xFF,
        word & 0xFF, (word >> 8) & 0xFF, (word >> 16) & 0xFF, (word >> 24) & 0xFF,
    ]).hex()


def _synthesize_valid_traces(case: bv_cases.CaseSpec, warmup_ms: int, measure_ms: int) -> tuple[dict[str, dict], dict[str, list]]:
    measure_end_ms = warmup_ms + measure_ms
    tx_by_ecu: dict[str, list] = {}
    for ecu in case.ecus:
        tx_list, seq, t = [], 0, ecu.can_offset_ms
        while t < measure_end_ms:
            for f_idx in range(ecu.can_frames):
                tx_list.append(bv_cases.TraceEvent("T", t, None, bv_cases.CAN_BASE_ID + ecu.ecu_id, seq & 0xFFFF,
                                                   _make_payload_hex(ecu.ecu_id, f_idx, seq & 0xFFFF, word=0xABC000 + t)))
                seq += 1
            t += ecu.can_period_ms
        tx_by_ecu[ecu.name] = tx_list

    summaries, traces = {}, {}
    for ecu in case.ecus:
        rx_list = [
            bv_cases.TraceEvent("R", ev.tx_ms, ((ev.tx_ms // ecu.step_ms) + 1) * ecu.step_ms, ev.can_id, ev.seq, ev.payload_hex)
            for sender in case.ecus if sender.name != ecu.name
            for ev in tx_by_ecu[sender.name]
        ]
        rx_list.sort(key=lambda ev: (ev.rx_ms, ev.tx_ms, ev.can_id, bv_verify._payload_u64_le(ev.payload_hex, ecu.name)))
        traces[ecu.name] = [*tx_by_ecu[ecu.name], *rx_list]
        summaries[ecu.name] = {
            "name": ecu.name, "configured_sample_period_ms": ecu.sample_ms, "effective_sample_period_ms": ecu.sample_ms,
            "sample_every_step_active": False, "saw_window_start": True, "saw_window_end": True,
            "window_start_step_ms": warmup_ms, "window_end_step_ms": measure_end_ms,
            "steady_start_ns": 1_000_000_000, "steady_end_ns": 1_025_000_000,
            "window_steps": measure_ms // ecu.step_ms,
            "tx_in_window": sum(1 for ev in tx_by_ecu[ecu.name] if warmup_ms <= ev.tx_ms < measure_end_ms),
            "rx_in_window": sum(1 for ev in rx_list if warmup_ms <= ev.tx_ms < measure_end_ms),
            "tx_total": len(tx_by_ecu[ecu.name]), "rx_total": len(rx_list), "sub_ms_rx_timestamps": 0,
            "state_digest_hex": f"{ecu.ecu_id + 1:016x}",
            "can_stats": {"frames_received": len(rx_list), "receive_overflows": 0, "frames_sent": len(tx_by_ecu[ecu.name]),
                          "sends_rejected": 0, "frames_dropped": 0, "port_receive_overflows": 0},
            "cpu": {"status": "available", "reason": None, "user_ms": 5.0, "sys_ms": 1.0, "total_ms": 6.0},
        }
    return summaries, traces


class TestBuildFlagExtraction(unittest.TestCase):
    def test_last_flag_wins_cmake_cache_fallback_and_unavailable(self):
        with tempfile.TemporaryDirectory() as tmp:
            bdir = Path(tmp)
            # Empty build dir -> unavailable.
            info0, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=False)
            self.assertEqual(info0["flags_source"], "unavailable")
            self.assertTrue(all(t == bv_flags._empty_target_flags() for t in info0["targets"].values()))

            # Multi-config cache without CMAKE_BUILD_TYPE -> unavailable.
            (bdir / "CMakeCache.txt").write_text("CMAKE_CONFIGURATION_TYPES:STRING=Debug;Release\nCMAKE_BUILD_TYPE:STRING=\n", encoding="utf-8")
            self.assertEqual(bv_prov.extract_build_provenance(bdir, None, is_windows=True)[0]["flags_source"], "unavailable")

            # Single-config CMakeCache fallback + @rsp expansion + fail-closed on missing rsp / unclosed quote.
            (bdir / "override_O0.rsp").write_text("-O0 -UNDEBUG\n", encoding="utf-8")
            (bdir / "CMakeCache.txt").write_text(
                "CMAKE_BUILD_TYPE:STRING=Release\nCMAKE_CXX_COMPILER:FILEPATH=/usr/bin/g++\n"
                "CMAKE_CXX_FLAGS_RELEASE:STRING=-O3 -DNDEBUG @override_O0.rsp\nVEHICLE_SIL_STATIC:BOOL=ON\n",
                encoding="utf-8",
            )
            info_c, cache = _extract(bdir, None)
            self.assertEqual((info_c["flags_source"], info_c["targets"]["vehicle_sil_launch"]["effective_opt_level"], info_c["targets"]["vehicle_sil_launch"]["ndebug"]), ("cmake_cache", "-O0", False))
            self.assertTrue(bv_prov._cache_bool(cache, "VEHICLE_SIL_STATIC"))

            (bdir / "override_O0.rsp").unlink()
            info_cm, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=False)
            self.assertEqual(info_cm["flags_source"], "unavailable")
            self.assertIn("unreadable response file(s) in CMakeCache.txt", info_cm["flags_warning"] or "")

            (bdir / "CMakeCache.txt").write_text('CMAKE_BUILD_TYPE:STRING=Release\nCMAKE_CXX_FLAGS_RELEASE:STRING=-DSTR="unclosed -O3\n', encoding="utf-8")
            info_cq, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=False)
            self.assertEqual(info_cq["flags_source"], "unavailable")
            self.assertIn("malformed CMAKE_CXX_FLAGS", info_cq["flags_warning"] or "")

            # compile_commands.json: last-flag-wins, ccache wrapper, sanitizers, Release mismatch warnings.
            (bdir / "CMakeCache.txt").write_text("CMAKE_BUILD_TYPE:STRING=Release\n", encoding="utf-8")
            _write_cc(bdir, "ccache /usr/bin/g++ -O2 -O0 -DNDEBUG -fsanitize=thread -g1 -c tools/launch/main.cpp")
            info, _ = _extract(bdir, {"ndebug": True})
            launch = info["targets"]["vehicle_sil_launch"]
            self.assertEqual((info["flags_source"], launch["optimization_flags"], launch["effective_opt_level"], launch["sanitizers"]), ("compile_commands.json", ["-O2", "-O0"], "-O0", ["-fsanitize=thread"]))
            self.assertIn("non-optimized", info["flags_warning"] or "")
            self.assertIn("sanitizers", info["flags_warning"] or "")

            # Partial compile_commands + external binary override + bench_ecu conflicts.
            (bdir / "compile_commands.json").write_text(json.dumps([_cc_entry(tmp, BENCH_TU, cmd="/usr/bin/g++ -O3 -DNDEBUG -c main.cpp")]), encoding="utf-8")
            info2, _ = _extract(
                bdir, {"compiler_id": "Clang", "ndebug": False, "optimize_macro": 0, "sanitizers": ["thread"]},
                launcher_path=Path(tmp).parent / "outside_launcher", bench_ecu_path=bdir / "tools/bench_ecu/vehicle_sil_bench_ecu",
            )
            warn = info2["flags_warning"] or ""
            for tok in ("missing target TU(s)", "--launcher", "optimize_macro=0", "ndebug", "sanitizers conflict"):
                self.assertIn(tok, warn)

    def test_windows_quoting_msvc_gnu_rsp_spaces_and_at_tokens(self):
        with tempfile.TemporaryDirectory() as tmp:
            bdir = Path(tmp)
            rsp_dir = bdir / "dir with spaces"
            rsp_dir.mkdir()
            (rsp_dir / "flags.rsp").write_text('"-O3" "-DNDEBUG=1" -fsanitize=address,undefined -fno-sanitize=undefined\n', encoding="utf-8")
            (bdir / "gnu.rsp").write_text("'-DMSG=hello @world' -DFOO=a\\ @b '-O3' '-DNDEBUG'\n", encoding="utf-8")
            (bdir / "@scope" / "inc").mkdir(parents=True)

            seen: list[str] = []
            _write_cc(
                bdir,
                '"C:\\msys64\\ucrt64\\bin\\ccache.exe" "C:\\msys64\\ucrt64\\bin\\g++.exe" @"dir with spaces/flags.rsp" -DMSG="\\"contact @admin\\"" -c main.cpp',
                core_cmd='"C:\\Program Files\\MSVC\\cl.exe" /Od /Oi /Ot /Oy /Og /fsanitize=address /DNDEBUG=1 -c participant_runtime.cpp',
                bench_cmd='"C:\\msys64\\ucrt64\\bin\\g++.exe" -O3 -fsanitize=thread -fno-sanitize=all -DNDEBUG -c main.cpp',
                win=True,
            )
            info, _ = _extract(bdir, {"compiler_id": "GNU", "ndebug": True, "optimize_macro": 1, "sanitizers": []},
                               is_windows=True, banner=lambda cp, _: seen.append(cp) or f"banner:{cp}")
            self.assertEqual(seen[0], r"C:\msys64\ucrt64\bin\g++.exe")
            self.assertEqual((info["targets"]["vehicle_sil_launch"]["effective_opt_level"], info["targets"]["vehicle_sil_launch"]["sanitizers"]), ("-O3", ["-fsanitize=address"]))
            self.assertEqual((info["targets"]["vehicle_sil_core"]["effective_opt_level"], info["targets"]["vehicle_sil_core"]["sanitizers"]), ("/Od", ["/fsanitize=address"]))
            self.assertEqual(info["targets"]["vehicle_sil_bench_ecu"]["sanitizers"], [])

            # Multi-token wrappers + GNU .rsp quoting + literal @ compiler/include/linker tokens.
            _write_cc(
                bdir,
                "cmake.exe -E env CCACHE_DIR=C:\\cache ccache.exe -o sloppiness=pch_defines g++.exe @gnu.rsp -I @scope/inc -c main.cpp",
                core_cmd="env -u CCACHE_DISABLE @tools/g++.exe @gnu.rsp -Xlinker @loader_path/libfoo.dylib -c participant_runtime.cpp",
                bench_cmd="x86_64-w64-mingw32-g++.exe @gnu.rsp -c main.cpp",
                win=True,
            )
            info_g, _ = _extract(bdir, {"ndebug": True}, is_windows=True, banner=lambda cp, _: f"banner:{cp}")
            self.assertEqual((info_g["flags_source"], info_g["flags_warning"]), ("compile_commands.json", None))
            self.assertEqual(info_g["targets"]["vehicle_sil_launch"]["compiler_banner"], "banner:g++.exe")
            self.assertEqual(info_g["targets"]["vehicle_sil_core"]["compiler_banner"], f"banner:{bdir / '@tools/g++.exe'}")

            # Compiler token 0 starting with @ under POSIX wrappers must not be treated as a response file.
            _write_cc(bdir, "ccache @tools/g++ -O3 -DNDEBUG -c main.cpp", core_cmd="env CCACHE_DIR=/tmp @tools/g++ -O3 -DNDEBUG -c participant_runtime.cpp")
            info_at, _ = _extract(bdir, None)
            self.assertEqual((info_at["flags_source"], info_at["flags_warning"]), ("compile_commands.json", None))

            # Unclosed quote in .rsp fails closed as unreadable.
            (bdir / "broken.rsp").write_text('"-O3 -DNDEBUG\n', encoding="utf-8")
            self.assertEqual(bv_flags._expand_response_files(["@broken.rsp"], bdir, windows=True)[1], ["@broken.rsp"])

    def test_ambiguity_identical_duplicates_and_response_file_faults(self):
        with tempfile.TemporaryDirectory() as tmp:
            bdir = Path(tmp)
            (bdir / "CMakeCache.txt").write_text("CMAKE_BUILD_TYPE:STRING=Release\nCMAKE_CXX_FLAGS_RELEASE:STRING=-O3 -DNDEBUG\n", encoding="utf-8")

            # Identical duplicates accepted without warning.
            _write_cc(bdir, "/usr/bin/g++ -O3 -DNDEBUG -c main.cpp", extra=[_cc_entry(tmp, LAUNCH_TU, cmd="/usr/bin/g++ -O3 -DNDEBUG -c main.cpp")])
            info_dup, _ = _extract(bdir, {"ndebug": True})
            self.assertEqual((info_dup["flags_source"], info_dup["flags_warning"]), ("compile_commands.json", None))

            # Partial ambiguity leaves target null, warns, does not emit false missing-TU.
            _write_cc(bdir, "/usr/bin/g++ -O3 -DNDEBUG -c main.cpp", extra=[_cc_entry(tmp, LAUNCH_TU, cmd="/usr/bin/g++ -O0 -c main.cpp")])
            info_pa, _ = _extract(bdir, {"ndebug": True})
            self.assertEqual((info_pa["flags_source"], info_pa["targets"]["vehicle_sil_launch"]), ("compile_commands.json", bv_flags._empty_target_flags()))
            self.assertIn("ambiguous compile_commands.json entries for vehicle_sil_launch", info_pa["flags_warning"] or "")
            self.assertNotIn("missing target TU(s)", info_pa["flags_warning"] or "")

            # All-targets ambiguity (or compiler conflict with banner=None) -> unavailable, no cache fallback, preserves external warnings.
            cc_conf = [_cc_entry(tmp, LAUNCH_TU, cmd="/usr/bin/g++ -O3 -DNDEBUG -c main.cpp"), _cc_entry(tmp, LAUNCH_TU, cmd="/usr/bin/clang++ -O3 -DNDEBUG -c main.cpp")]
            (bdir / "compile_commands.json").write_text(json.dumps(cc_conf), encoding="utf-8")
            info_all, _ = _extract(bdir, {"ndebug": False}, banner=None, launcher_path=Path(tmp).parent / "out_l", bench_ecu_path=Path(tmp).parent / "out_b")
            self.assertEqual(info_all["flags_source"], "unavailable")
            for tok in ("ambiguous compile_commands.json entries for vehicle_sil_launch", "--launcher", "--bench-ecu", "compiled without NDEBUG"):
                self.assertIn(tok, info_all["flags_warning"] or "")

            # Partial & all-configs unreadable response files never collapse to optimization_flags: [].
            _write_cc(bdir, "/usr/bin/g++ -O3 @missing.rsp -c main.cpp")
            info_pr, _ = _extract(bdir, {"ndebug": True})
            self.assertEqual((info_pr["flags_source"], info_pr["targets"]["vehicle_sil_launch"]), ("compile_commands.json", bv_flags._empty_target_flags()))
            self.assertIn("vehicle_sil_launch (@missing.rsp)", info_pr["flags_warning"] or "")
            self.assertNotIn("missing target TU(s)", info_pr["flags_warning"] or "")

            cc_unr = [_cc_entry(tmp, LAUNCH_TU, cmd="/usr/bin/g++ @debug.rsp -c main.cpp"), _cc_entry(tmp, LAUNCH_TU, cmd="/usr/bin/g++ @release.rsp -c main.cpp")]
            (bdir / "compile_commands.json").write_text(json.dumps(cc_unr), encoding="utf-8")
            info_ur, _ = _extract(bdir, {"ndebug": True})
            self.assertEqual(info_ur["flags_source"], "unavailable")
            self.assertIn("@debug.rsp", info_ur["flags_warning"] or "")
            self.assertIn("@release.rsp", info_ur["flags_warning"] or "")

            # Nested response file resolves relative to entry dir; depth limit >= 4 and OSError mark unreadable.
            sub = bdir / "CMakeFiles" / "launch.dir"
            sub.mkdir(parents=True)
            (sub / "outer.rsp").write_text("@CMakeFiles/launch.dir/inner.rsp\n", encoding="utf-8")
            (sub / "inner.rsp").write_text("-O3 -DNDEBUG\n", encoding="utf-8")
            _write_cc(bdir, "/usr/bin/g++ @CMakeFiles/launch.dir/outer.rsp -c main.cpp")
            info_nest, _ = _extract(bdir, None)
            self.assertEqual((info_nest["targets"]["vehicle_sil_launch"]["effective_opt_level"], info_nest["flags_warning"]), ("-O3", None))

            for a, b in (("a.rsp", "@b.rsp"), ("b.rsp", "@c.rsp"), ("c.rsp", "@d.rsp"), ("d.rsp", "@e.rsp"), ("e.rsp", "-O3")):
                (bdir / a).write_text(b + "\n", encoding="utf-8")
            self.assertEqual(bv_flags._expand_response_files(["@a.rsp"], bdir, windows=False)[1], ["@e.rsp"])

            (bdir / "denied.rsp").write_text("-O3\n", encoding="utf-8")
            orig_rb = Path.read_bytes
            with mock.patch.object(Path, "read_bytes", lambda sp, *a, **kw: (_ for _ in ()).throw(PermissionError("denied")) if sp.name == "denied.rsp" else orig_rb(sp, *a, **kw)):
                self.assertEqual(bv_flags._expand_response_files(["@denied.rsp"], bdir, windows=False)[1], ["@denied.rsp"])

            # UTF-16LE BOM decoded cleanly; conflicting UTF-16LE flagged ambiguous; BOM-less UTF-16 & binary fail closed.
            (bdir / "rel_u16.rsp").write_bytes("/O2 /DNDEBUG\n".encode("utf-16"))
            (bdir / "dbg_u16.rsp").write_bytes("/Od\n".encode("utf-16"))
            _write_cc(bdir, "cl.exe @rel_u16.rsp -c main.cpp", core_cmd="cl.exe /O2 /DNDEBUG -c p.cpp", bench_cmd="cl.exe /O2 /DNDEBUG -c b.cpp", win=True)
            self.assertEqual(_extract(bdir, None, is_windows=True)[0]["targets"]["vehicle_sil_launch"]["effective_opt_level"], "/O2")

            (bdir / "compile_commands.json").write_text(json.dumps([_cc_entry(tmp, LAUNCH_TU, cmd="cl.exe @dbg_u16.rsp -c m.cpp", win=True), _cc_entry(tmp, LAUNCH_TU, cmd="cl.exe @rel_u16.rsp -c m.cpp", win=True)]), encoding="utf-8")
            self.assertIn("ambiguous", _extract(bdir, None, is_windows=True)[0]["flags_warning"] or "")

            (bdir / "bomless.rsp").write_bytes("/O2\n".encode("utf-16-le"))
            (bdir / "bin.rsp").write_bytes(b"\x80\x81\xfe\x82")
            (bdir / "compile_commands.json").write_text(json.dumps([_cc_entry(tmp, LAUNCH_TU, cmd="/usr/bin/g++ @bomless.rsp -c m.cpp"), _cc_entry(tmp, LAUNCH_TU, cmd="/usr/bin/g++ @bin.rsp -c m.cpp")]), encoding="utf-8")
            warn_u16 = _extract(bdir, None)[0]["flags_warning"] or ""
            self.assertTrue("@bomless.rsp" in warn_u16 and "@bin.rsp" in warn_u16, warn_u16)

    def test_chdir_and_shell_wrappers_and_relative_compiler_resolution(self):
        with tempfile.TemporaryDirectory() as tmp:
            bdir = Path(tmp)
            alt, alt_sub, a_dir, ab_dir, b_dir = bdir / "alt", bdir / "alt/sub", bdir / "a", bdir / "a/b", bdir / "b"
            for d in (alt_sub, ab_dir, b_dir):
                d.mkdir(parents=True)
            (bdir / "flags.rsp").write_text("-O0\n", encoding="utf-8")
            (a_dir / "flags.rsp").write_text("-O1\n", encoding="utf-8")
            (alt / "flags.rsp").write_text("-O3 -DNDEBUG\n", encoding="utf-8")
            (alt / "inner.rsp").write_text("-O3 -DNDEBUG\n", encoding="utf-8")
            (alt_sub / "outer.rsp").write_text("@inner.rsp\n", encoding="utf-8")
            (ab_dir / "flags.rsp").write_text("-O2 -DNDEBUG\n", encoding="utf-8")
            (b_dir / "flags.rsp").write_text("-O3 -DNDEBUG\n", encoding="utf-8")

            # env -C / --chdir / cmake -E chdir resolve response files in effective dir (never poisoned base dir).
            entries = [
                _cc_entry(tmp, LAUNCH_TU, cmd="env -C alt /usr/bin/g++ @flags.rsp -c main.cpp"),
                _cc_entry(tmp, CORE_TU, cmd="cmake -E chdir alt /usr/bin/g++ @sub/outer.rsp -c participant_runtime.cpp"),
                _cc_entry(tmp, BENCH_TU, args=["env", "--chdir=alt", "/usr/bin/g++", "@flags.rsp", "-c", "main.cpp"]),
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(entries), encoding="utf-8")
            info, _ = _extract(bdir, None)
            self.assertTrue(all(t["effective_opt_level"] == "-O3" for t in info["targets"].values()))

            # Chained chdirs and single-env repeated -C (last-wins).
            _write_cc(
                bdir,
                "env -C a env -i -C b /usr/bin/g++ @flags.rsp -c main.cpp",
                core_cmd="cmake -E chdir a cmake -E chdir b cmake -E env FOO=1 ccache /usr/bin/g++ @flags.rsp -c p.cpp",
                bench_cmd="env -C a -C b /usr/bin/g++ @flags.rsp -c main.cpp",
            )
            info_c, _ = _extract(bdir, None)
            self.assertEqual(
                (info_c["targets"]["vehicle_sil_launch"]["effective_opt_level"],
                 info_c["targets"]["vehicle_sil_core"]["effective_opt_level"],
                 info_c["targets"]["vehicle_sil_bench_ecu"]["effective_opt_level"]),
                ("-O2", "-O2", "-O3"),
            )

            # Missing rsp in effective dir never falls back to base dir's flags.rsp.
            (alt / "flags.rsp").unlink()
            _write_cc(bdir, "env -C alt /usr/bin/g++ @flags.rsp -c main.cpp", core_cmd="env -C nonexistent /usr/bin/g++ @../flags.rsp -c p.cpp", bench_cmd="cmake -E chdir nonexistent /usr/bin/g++ @flags.rsp -c b.cpp")
            info_miss, _ = _extract(bdir, None)
            self.assertEqual(info_miss["flags_source"], "unavailable")
            self.assertIn("unreadable response file(s)", info_miss["flags_warning"] or "")

            # Unsupported chdir/shell wrappers fail closed; safely quoted metacharacters pass.
            for cmd, is_win in (
                ('sh -c "cd alt && /usr/bin/g++ @flags.rsp -c main.cpp"', False),
                ("cd alt && /usr/bin/g++ @flags.rsp -c main.cpp", False),
                ("env -iCalt /usr/bin/g++ @flags.rsp -c main.cpp", False),
                ("env --null /usr/bin/g++ @flags.rsp -c main.cpp", False),
                ("ccache -other-flag /usr/bin/g++ @flags.rsp -c main.cpp", False),
                ("cmake -E time /usr/bin/g++ @flags.rsp -c main.cpp", False),
                ("/usr/bin/g++ $(cat alt/flags.rsp) -c main.cpp", False),
                ("/usr/bin/g++ $FLAGS -c main.cpp", False),
                ("/usr/bin/g++ -O3 -c main.cpp\n/usr/bin/g++ -O0 -c main.cpp", False),
                ("/usr/bin/g++ -O3 -c main.cpp # -O0", False),
                ('cmd.exe /c "cd alt && cl.exe @flags.rsp /c main.cpp"', True),
                ("cl.exe /O2 /c main.cpp && cl.exe /Od /c main.cpp", True),
            ):
                with self.subTest(shell_cmd=cmd):
                    (bdir / "compile_commands.json").write_text(json.dumps([_cc_entry(tmp, LAUNCH_TU, cmd=cmd, win=is_win)]), encoding="utf-8")
                    info_bad, _ = _extract(bdir, None, is_windows=is_win)
                    self.assertEqual(info_bad["flags_source"], "unavailable")
                    self.assertIn("malformed compile_commands.json command", info_bad["flags_warning"] or "")

            entries_safe = [
                _cc_entry(tmp, LAUNCH_TU, cmd='/usr/bin/g++ -DSEP=";" -DMAC=\'a;b $FOO `x`\' -DESC=\\$BAR -O3 -DNDEBUG -c main.cpp'),
                _cc_entry(tmp, CORE_TU, args=["/usr/bin/g++", "-DFOO=$BAR", "-DSEP=;", "-O3", "-DNDEBUG", "-c", "p.cpp"]),
                _cc_entry(tmp, BENCH_TU, cmd='/usr/bin/g++ -DSTR="\\$ESCAPED" -DFOO=#1 -O3 -DNDEBUG -c main.cpp'),
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(entries_safe), encoding="utf-8")
            info_safe, _ = _extract(bdir, None)
            self.assertEqual((info_safe["flags_source"], info_safe["flags_warning"]), ("compile_commands.json", None))

            # Relative compiler ./my-g++ resolved in effective dir regardless of cwd; conflict across alt1/alt2 detected; nonexistent fails closed.
            alt1, alt2 = bdir / "alt1", bdir / "alt2"
            alt1.mkdir()
            alt2.mkdir()
            if os.name != "nt":
                for d, banner_txt in ((bdir, "POISON 0.0"), (alt1, "g++ (GCC) 14.2.0")):
                    exe = d / "my-g++"
                    exe.write_text(f"#!/bin/sh\necho '{banner_txt}'\n", encoding="utf-8")
                    exe.chmod(0o755)
                (alt1 / "flags.rsp").write_text("-O3 -DNDEBUG\n", encoding="utf-8")
                (bdir / "compile_commands.json").write_text(json.dumps([_cc_entry(tmp, s, cmd="env -C alt1 ./my-g++ @flags.rsp -c x.cpp") for s in bv_cases.TARGET_TU_SUFFIXES.values()]), encoding="utf-8")
                old_cwd = os.getcwd()
                try:
                    os.chdir(bdir)
                    info_rel, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=False)
                finally:
                    os.chdir(old_cwd)
                self.assertEqual(info_rel["targets"]["vehicle_sil_launch"]["compiler_banner"], "g++ (GCC) 14.2.0")

            _write_cc(bdir, "env -C alt1 ./my-g++ -O3 -DNDEBUG -c main.cpp", extra=[_cc_entry(tmp, LAUNCH_TU, cmd="env -C alt2 ./my-g++ -O3 -DNDEBUG -c main.cpp")])
            self.assertIn("ambiguous", _extract(bdir, None, banner=None)[0]["flags_warning"] or "")

            (bdir / "compile_commands.json").write_text(json.dumps([_cc_entry(tmp, LAUNCH_TU, cmd="env -C nonexistent ./my-g++ -O3 -c main.cpp")]), encoding="utf-8")
            info_ne, _ = _extract(bdir, None, banner=lambda *a: (_ for _ in ()).throw(AssertionError("must not invoke banner")))
            self.assertEqual(info_ne["flags_source"], "unavailable")

    def test_malformed_entries_compiler_names_and_msys2_path_semantics(self):
        with tempfile.TemporaryDirectory() as tmp:
            bdir = Path(tmp)
            (bdir / "CMakeCache.txt").write_text("CMAKE_BUILD_TYPE:STRING=Release\nCMAKE_CXX_FLAGS_RELEASE:STRING=-O3 -DNDEBUG\n", encoding="utf-8")
            (bdir / "compile_commands.json").write_text('[{"file": "tools/launch/main.cpp"', encoding="utf-8")
            self.assertEqual(bv_prov.extract_build_provenance(bdir, None, is_windows=False)[0]["flags_source"], "unavailable")

            malformed = [
                ({"directory": tmp, "file": f"{tmp}/{LAUNCH_TU}", "command": None}, False),
                ({"directory": tmp, "file": f"{tmp}/{LAUNCH_TU}", "command": '-O3 -c main.cpp'}, False),
                ({"directory": tmp, "file": f"{tmp}/{LAUNCH_TU}", "command": '/usr/bin/g++ -DSTR="unclosed -O3 -c main.cpp'}, False),
                ({"directory": tmp, "file": f"{tmp}/{LAUNCH_TU}", "command": "ccache env FOO=1"}, False),
                ({"directory": tmp, "file": f"{tmp}/{LAUNCH_TU}", "arguments": ["-O3", "-c", "main.cpp"]}, False),
                ({"directory": tmp, "file": f"{tmp}/{LAUNCH_TU}", "arguments": ["/usr/bin/g++"]}, False),
                ({"directory": tmp, "file": f"{tmp}/{LAUNCH_TU}", "arguments": ['"/usr/bin/g++"', "-O3", "-c", "main.cpp"]}, False),
                ({"directory": "rel/dir", "file": f"{tmp}/{LAUNCH_TU}", "command": "/usr/bin/g++ -O3 -c main.cpp"}, False),
                ({"directory": tmp, "file": f"{tmp}\\tools\\launch\\main.cpp", "arguments": ["/O2", "/c", "main.cpp"]}, True),
                ({"directory": tmp, "file": f"{tmp}\\tools\\launch\\main.cpp", "arguments": ["D:g++.exe", "-O3", "-c", "main.cpp"]}, True),
                ({"directory": tmp, "file": f"{tmp}\\tools\\launch\\main.cpp", "command": "cmake.exe -E chdir D:alt cl.exe -c main.cpp"}, True),
            ]
            for entry, is_win in malformed:
                with self.subTest(entry=entry):
                    (bdir / "compile_commands.json").write_text(json.dumps([entry]), encoding="utf-8")
                    info_m, _ = _extract(bdir, None, is_windows=is_win)
                    self.assertEqual(info_m["flags_source"], "unavailable")
                    self.assertIn("malformed compile_commands.json command", info_m["flags_warning"] or "")

            for bad_payload in ([None], [{"directory": tmp, "file": "", "command": "/usr/bin/g++ -O3 -c m.cpp"}]):
                (bdir / "compile_commands.json").write_text(json.dumps(bad_payload), encoding="utf-8")
                self.assertEqual(bv_prov.extract_build_provenance(bdir, None, is_windows=False)[0]["flags_source"], "unavailable")

            # Legitimate unoptimized invocation records optimization_flags: [] (distinct from null).
            (bdir / "CMakeCache.txt").unlink()
            (bdir / "compile_commands.json").write_text(json.dumps([_cc_entry(tmp, s, args=["/usr/bin/g++", "-c", "x.cpp"]) for s in bv_cases.TARGET_TU_SUFFIXES.values()]), encoding="utf-8")
            info_u, _ = _extract(bdir, None)
            self.assertEqual((info_u["targets"]["vehicle_sil_launch"]["optimization_flags"], info_u["targets"]["vehicle_sil_launch"]["effective_opt_level"]), ([], None))

            # Real-world compiler names & Windows drive-relative path rejection.
            for compiler, is_win in (("x86_64-w64-mingw32-g++-posix", False), ("g++-mp-14", False), ("/usr/bin/clang++.real", False), (r"C:\emsdk\em++.bat", True), ("icx-cl", False), ("mpicxx", False)):
                self.assertTrue(bv_flags._is_plausible_compiler_token(compiler, windows=is_win), compiler)
            self.assertIsNone(bv_flags._resolve_path_in_dir(bdir, "D:flags.rsp", windows=True))

            # Simulated MSYS2 WindowsPath (drive-required is_absolute() and '/' str()).
            tmp_norm = str(bdir).replace("\\", "/")
            tmp_prefix = tmp_norm.rstrip("/") + "/"
            (bdir / "flags.rsp").write_text("-O3 -DNDEBUG\n", encoding="utf-8")

            class _MsysSimulatedPath(type(Path())):
                def is_absolute(self) -> bool:
                    raw = super().__str__()
                    norm = raw.replace("\\", "/")
                    return PureWindowsPath(raw).is_absolute() or norm == tmp_norm or norm.startswith(tmp_prefix)

                def __str__(self) -> str:
                    return super().__str__().replace("\\", "/")

            msys_bdir = _MsysSimulatedPath(tmp)
            with mock.patch.object(bv_flags, "Path", _MsysSimulatedPath):
                self.assertEqual(bv_flags._resolve_compiler_path("/usr/bin/g++", msys_bdir / "nonexistent", windows=False), "/usr/bin/g++")
                self.assertIsNone(bv_flags._resolve_path_in_dir(msys_bdir / "nonexistent", "../flags.rsp", windows=False))

                _write_cc(
                    bdir,
                    '"C:\\msys64\\ucrt64\\bin\\ccache.exe" "C:\\msys64\\ucrt64\\bin\\g++.exe" @flags.rsp -c main.cpp',
                    core_cmd='cmake.exe -E chdir nonexistent "C:\\msys64\\ucrt64\\bin\\g++.exe" @../flags.rsp -c p.cpp',
                    bench_cmd='"C:\\msys64\\ucrt64\\bin\\g++.exe" -O3 -DNDEBUG -c main.cpp',
                    win=True,
                )
                seen_win: list[str] = []
                info_w, _ = _extract(msys_bdir, None, is_windows=True, banner=lambda cp, _: seen_win.append(cp) or "g++")
                self.assertEqual(seen_win, [r"C:\msys64\ucrt64\bin\g++.exe"] * 3)
                self.assertIn("@../flags.rsp", info_w["flags_warning"] or "")

            # Windows slash/case/dot duplicate compiler spellings compare equal.
            _write_cc(
                bdir,
                '"C:\\msys64\\ucrt64\\bin\\g++.exe" -O3 -DNDEBUG -c main.cpp',
                core_cmd='"C:/msys64/ucrt64/bin/g++.exe" -O3 -DNDEBUG -c p.cpp',
                bench_cmd='"C:\\msys64\\ucrt64\\bin\\g++.exe" -O3 -DNDEBUG -c main.cpp',
                extra=[_cc_entry(tmp, LAUNCH_TU, cmd='"c:/msys64/ucrt64/bin/./g++.exe" -O3 -DNDEBUG -c main.cpp', win=True)],
                win=True,
            )
            info_eq, _ = _extract(bdir, None, is_windows=True)
            self.assertEqual((info_eq["flags_source"], info_eq["flags_warning"]), ("compile_commands.json", None))


@unittest.skipUnless(shutil.which("git"), "git executable is required for dependency provenance tests")
class TestDependencyProvenance(unittest.TestCase):
    @staticmethod
    def _git(cwd: Path, *args: str) -> str:
        env = {k: v for k, v in os.environ.items() if not k.upper().startswith("GIT_")}
        env.update({
            "GIT_AUTHOR_NAME": "Test", "GIT_AUTHOR_EMAIL": "t@example.com",
            "GIT_COMMITTER_NAME": "Test", "GIT_COMMITTER_EMAIL": "t@example.com",
            "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_SYSTEM": os.devnull,
        })
        return subprocess.run(["git", *args], cwd=cwd, env=env, check=True, capture_output=True, text=True, encoding="utf-8", stdin=subprocess.DEVNULL).stdout.strip()

    def _init_repo(self, repo_dir: Path, filename: str, tag: str, *, separate_git_dir: Path | None = None) -> str:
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

    def test_uninitialized_and_degenerate_silkit_submodule_records_null(self):
        with tempfile.TemporaryDirectory() as tmp:
            parent = Path(tmp) / "repo"
            parent_sha = self._init_repo(parent, "README.md", "v9.9.9-parent")
            silkit_dir = parent / "external" / "sil-kit"
            silkit_dir.mkdir(parents=True)

            repo_info, deps = bv_prov._collect_repo_and_dependency_provenance({"vehicle_sil": "0.4.0", "features": []}, {}, root=parent)
            self.assertEqual((repo_info["git_commit"], deps["sil_kit"]["submodule_commit"], deps["sil_kit"]["tag"]), (parent_sha, None, None))

            # Bogus empty .git dir and degenerate .git file pointing to parent .git both fail closed.
            (silkit_dir / ".git").mkdir()
            self.assertIsNone(bv_prov._collect_repo_and_dependency_provenance({"vehicle_sil": "0.4.0", "features": []}, {}, root=parent)[1]["sil_kit"]["submodule_commit"])
            (silkit_dir / ".git").rmdir()
            (silkit_dir / ".git").write_text(f"gitdir: {(parent / '.git').as_posix()}\n", encoding="utf-8")
            self.assertIsNone(bv_prov._collect_repo_and_dependency_provenance({"vehicle_sil": "0.4.0", "features": []}, {}, root=parent)[1]["sil_kit"]["submodule_commit"])

    def test_initialized_submodule_git_dir_env_and_linked_worktree(self):
        with tempfile.TemporaryDirectory() as tmp:
            main_repo = Path(tmp) / "main_repo"
            main_sha = self._init_repo(main_repo, "README.md", "v9.9.9-main")
            silkit_dir = main_repo / "external" / "sil-kit"
            silkit_sha = self._init_repo(silkit_dir, "CMakeLists.txt", "v5.0.8-silkit", separate_git_dir=main_repo / ".git/modules/external/sil-kit")
            self.assertNotEqual(main_sha, silkit_sha)

            # Exported GIT_DIR/GIT_WORK_TREE must not leak parent repo into sil-kit.
            with mock.patch.dict(os.environ, {"GIT_DIR": str(main_repo / ".git"), "GIT_WORK_TREE": str(main_repo)}):
                repo_info, deps = bv_prov._collect_repo_and_dependency_provenance({"vehicle_sil": "0.4.0", "features": ["control-server"]}, {"VEHICLE_SIL_STATIC": "ON"}, root=main_repo)
            self.assertEqual((repo_info["git_commit"], deps["sil_kit"]["submodule_commit"], deps["sil_kit"]["tag"]), (main_sha, silkit_sha, "v5.0.8-silkit"))
            self.assertTrue(deps["sil_kit"]["static_linked"] and deps["control_server_built"])

            # Linked worktree rejects degenerate main .git pointer, accepts real worktree submodule.
            wt_dir = Path(tmp) / "linked_wt"
            self._git(main_repo, "worktree", "add", "-b", "wt-branch", wt_dir.as_posix())
            wt_silkit = wt_dir / "external" / "sil-kit"
            wt_silkit.mkdir(parents=True)
            (wt_silkit / ".git").write_text(f"gitdir: {(main_repo / '.git').as_posix()}\n", encoding="utf-8")
            self.assertIsNone(bv_prov._collect_repo_and_dependency_provenance({"vehicle_sil": "0.4.0", "features": []}, {}, root=wt_dir)[1]["sil_kit"]["submodule_commit"])

            (wt_silkit / ".git").unlink()
            wt_sub_sha = self._init_repo(wt_silkit, "CMakeLists.txt", "v5.0.8-wt", separate_git_dir=main_repo / ".git/worktrees/linked_wt/modules/external/sil-kit")
            _, deps2 = bv_prov._collect_repo_and_dependency_provenance({"vehicle_sil": "0.4.0", "features": []}, {}, root=wt_dir)
            self.assertEqual((deps2["sil_kit"]["submodule_commit"], deps2["sil_kit"]["tag"]), (wt_sub_sha, "v5.0.8-wt"))


class TestWindowsMsysGitPathNormalization(unittest.TestCase):
    def test_msys_drive_and_cygpath_virtual_mount_normalization(self):
        self.assertEqual(bv_prov._msys_to_windows_path("/c"), "C:/")
        self.assertEqual(bv_prov._msys_to_windows_path("/d/a/repo"), "D:/a/repo")
        self.assertEqual(bv_prov._msys_to_windows_path("/cygdrive/c/Users/dev"), "C:/Users/dev")
        self.assertEqual(bv_prov._msys_to_windows_path("/usr/bin/git"), "/usr/bin/git")
        self.assertEqual(bv_prov._msys_to_windows_path("//server/share/repo"), "//server/share/repo")

        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp).resolve() if os.name == "nt" else Path("D:/a/vehicle-sil")
            cwd = base / "external" / "sil-kit"
            text = cwd.as_posix()
            msys_cwd = f"/{text[0].lower()}{text[2:]}" if len(text) >= 2 and text[1] == ":" else text
            with mock.patch.object(bv_prov.os, "name", "nt"), mock.patch.object(bv_prov, "_cygpath_to_windows", return_value=None):
                self.assertEqual(bv_prov._path_compare_key(bv_prov._normalize_git_path(msys_cwd.swapcase(), cwd)), bv_prov._path_compare_key(cwd))
                self.assertEqual(bv_prov._path_compare_key(bv_prov._normalize_git_path("../../.git/modules/external/sil-kit", cwd)), bv_prov._path_compare_key(base / ".git/modules/external/sil-kit"))

            win_tmp_target = base / "repo" / ".git"
            with mock.patch.object(bv_prov.os, "name", "nt"), mock.patch.object(bv_prov, "_cygpath_to_windows", side_effect=lambda raw: str(win_tmp_target) if raw == "/tmp/t/repo/.git" else None):
                self.assertEqual(bv_prov._path_compare_key(bv_prov._normalize_git_path("/tmp/t/repo/.git", cwd)), bv_prov._path_compare_key(win_tmp_target))

    def test_collect_dependency_provenance_handles_msys_tmp_and_fails_closed_without_cygpath(self):
        with tempfile.TemporaryDirectory() as tmp:
            parent = (Path(tmp).resolve() / "repo") if os.name == "nt" else Path("C:/Users/runneradmin/Temp/repo")
            silkit = parent / "external" / "sil-kit"
            if os.name == "nt":
                (silkit / ".git").mkdir(parents=True)

            parent_sha, silkit_sha = "1" * 40, "2" * 40
            msys_parent_git, msys_silkit_git = "/tmp/tmp999/repo/.git", "/tmp/tmp999/repo/.git/modules/external/sil-kit"

            def fake_cygpath(raw: str) -> str | None:
                return {msys_parent_git: str(parent / ".git"), msys_silkit_git: str(parent / ".git/modules/external/sil-kit")}.get(raw.lower())

            orig_exists = Path.exists

            def run_case(git_fn, cyg_fn):
                with (
                    mock.patch.object(bv_prov.os, "name", "nt"),
                    mock.patch.object(bv_prov, "_cygpath_to_windows", side_effect=cyg_fn),
                    mock.patch.object(bv_prov, "_git_output", side_effect=git_fn),
                    mock.patch.object(bv_prov.subprocess, "run", return_value=types.SimpleNamespace(returncode=0)),
                    mock.patch.object(Path, "exists", lambda sp: True if sp == silkit / ".git" else orig_exists(sp)),
                ):
                    return bv_prov._collect_repo_and_dependency_provenance({"vehicle_sil": "0.4.0", "features": []}, {}, root=parent)

            def base_git(args, cwd=None):
                if cwd == parent:
                    return parent_sha if args == ["rev-parse", "HEAD"] else (msys_parent_git if args in (["rev-parse", "--git-dir"], ["rev-parse", "--git-common-dir"]) else None)
                if cwd == silkit:
                    if args == ["rev-parse", "--show-prefix"]:
                        return ""
                    if args in (["rev-parse", "--git-dir"], ["rev-parse", "--git-common-dir"]):
                        return msys_silkit_git
                    if args == ["rev-parse", "HEAD"]:
                        return silkit_sha
                    if args == ["describe", "--tags", "--exact-match"]:
                        return "v5.0.8"
                return None

            repo_info, deps = run_case(base_git, fake_cygpath)
            self.assertEqual((repo_info["git_commit"], deps["sil_kit"]["submodule_commit"], deps["sil_kit"]["tag"]), (parent_sha, silkit_sha, "v5.0.8"))
            # Non-empty --show-prefix (climbed), swapped-case parent leak, and missing cygpath all fail closed.
            self.assertIsNone(run_case(lambda a, cwd=None: "external/sil-kit/" if cwd == silkit and a == ["rev-parse", "--show-prefix"] else base_git(a, cwd=cwd), fake_cygpath)[1]["sil_kit"]["submodule_commit"])
            self.assertIsNone(run_case(lambda a, cwd=None: msys_parent_git.swapcase() if cwd == silkit and a in (["rev-parse", "--git-dir"], ["rev-parse", "--git-common-dir"]) else base_git(a, cwd=cwd), fake_cygpath)[1]["sil_kit"]["submodule_commit"])
            self.assertIsNone(run_case(lambda a, cwd=None: ".git" if cwd == parent and a in (["rev-parse", "--git-dir"], ["rev-parse", "--git-common-dir"]) else (msys_parent_git if cwd == silkit and a in (["rev-parse", "--git-dir"], ["rev-parse", "--git-common-dir"]) else base_git(a, cwd=cwd)), lambda _: None)[1]["sil_kit"]["submodule_commit"])

    @unittest.skipUnless(shutil.which("git"), "git executable is required")
    def test_git_ceiling_directories_env_does_not_leak_ancestor_repo_into_silkit(self):
        with tempfile.TemporaryDirectory() as tmp:
            mono = Path(tmp) / "monorepo"
            TestDependencyProvenance()._init_repo(mono, "top.txt", "v9.9.9-monorepo")
            vsil = mono / "subprojects" / "vehicle-sil"
            silkit = vsil / "external" / "sil-kit"
            silkit.mkdir(parents=True)
            (silkit / ".git").write_text(f"gitdir: {(mono / '.git').as_posix()}\n", encoding="utf-8")
            with mock.patch.dict(os.environ, {"GIT_CEILING_DIRECTORIES": str(mono / "subprojects")}):
                _, deps = bv_prov._collect_repo_and_dependency_provenance({"vehicle_sil": "0.4.0", "features": []}, {}, root=vsil)
            self.assertIsNone(deps["sil_kit"]["submodule_commit"])


class TestAlignmentValidation(unittest.TestCase):
    def test_alignment_and_cli_exit_2(self):
        cases = bv_cases.resolve_cases("canonical")
        bv_cases.validate_window_alignment(cases, warmup_ms=200, measure_ms=20000)
        bv_cases.validate_window_alignment(cases, warmup_ms=0, measure_ms=10)
        for w, m in ((55, 200), (50, 205), (-10, 200), (0, 0)):
            with self.assertRaises(bv_cases.UsageError):
                bv_cases.validate_window_alignment(cases, warmup_ms=w, measure_ms=m)
        self.assertEqual(BV_CLI.main(["--warmup-ms", "55", "--measure-ms", "200"]), 2)


class TestCausalTraceVerifier(unittest.TestCase):
    def test_valid_canonical_cases_and_injected_faults(self):
        for cid in bv_cases.CANONICAL_CASE_IDS:
            case = bv_cases.ALL_CASES[cid]
            summaries, traces = _synthesize_valid_traces(case, warmup_ms=50, measure_ms=200)
            res = bv_verify.verify_iteration_traces(case, 50, 200, summaries, traces)
            if cid == "case_a_1ecu_1ms":
                self.assertEqual((res["tx_total"], res["rx_total"]), (25, 0))
            else:
                self.assertEqual((res["tx_total"], res["rx_total"], res["comm_events_verified"]), (125, 500, 625))
            if cid == "case_c_5ecu_mixed":
                self.assertEqual(len([ev for ev in traces["ecu0"] if ev.direction == "R" and ev.rx_ms == 250]), 4)

        case = bv_cases.ALL_CASES["case_c_5ecu_mixed"]
        base_s, base_t = _synthesize_valid_traces(case, warmup_ms=50, measure_ms=200)

        def mutate_and_expect_fail(fn) -> None:
            s, t = copy.deepcopy(base_s), copy.deepcopy(base_t)
            fn(s, t)
            with self.assertRaises(bv_cases.VerificationError):
                bv_verify.verify_iteration_traces(case, 50, 200, s, t)

        mutate_and_expect_fail(lambda s, t: t["ecu1"].__setitem__(next(i for i, e in enumerate(t["ecu1"]) if e.direction == "R"), dataclasses.replace(next(e for e in t["ecu1"] if e.direction == "R"), rx_ms=next(e for e in t["ecu1"] if e.direction == "R").rx_ms + 1)))
        mutate_and_expect_fail(lambda s, t: (t.__setitem__("ecu0", [e for e in t["ecu0"] if not (e.direction == "R" and e.rx_ms == 250)]), s["ecu0"].__setitem__("rx_total", s["ecu0"]["rx_total"] - 4), s["ecu0"].__setitem__("rx_in_window", s["ecu0"]["rx_in_window"] - 4)))
        mutate_and_expect_fail(lambda s, t: t["ecu0"].append(bv_cases.TraceEvent("T", 250, None, 0x100, 25, _make_payload_hex(0, 0, 25))))
        mutate_and_expect_fail(lambda s, t: t["ecu1"].append(next(e for e in t["ecu1"] if e.direction == "R")))
        mutate_and_expect_fail(lambda s, t: t["ecu2"].__setitem__(next(i for i, e in enumerate(t["ecu2"]) if e.direction == "R"), dataclasses.replace(next(e for e in t["ecu2"] if e.direction == "R"), payload_hex="deadbeef00000000")))
        mutate_and_expect_fail(lambda s, t: s["ecu0"].__setitem__("window_steps", s["ecu0"]["window_steps"] - 1))
        mutate_and_expect_fail(lambda s, t: s["ecu1"]["can_stats"].__setitem__("receive_overflows", 1))
        mutate_and_expect_fail(lambda s, t: s["ecu1"].pop("can_stats"))
        mutate_and_expect_fail(lambda s, t: s["ecu0"]["can_stats"].__setitem__("frames_sent", s["ecu0"]["can_stats"]["frames_sent"] + 1))
        mutate_and_expect_fail(lambda s, t: s["ecu0"]["can_stats"].__setitem__("frames_received", s["ecu0"]["can_stats"]["frames_received"] + 5))
        mutate_and_expect_fail(lambda s, t: t.__setitem__("ecu0", [e for e in t["ecu0"] if e.direction == "T"] + list(reversed([e for e in t["ecu0"] if e.direction == "R"]))))
        mutate_and_expect_fail(lambda s, t: s["ecu0"].__setitem__("sub_ms_rx_timestamps", 1))
        mutate_and_expect_fail(lambda s, t: t["ecu0"].__setitem__(next(i for i, e in enumerate(t["ecu0"]) if e.direction == "T"), dataclasses.replace(next(e for e in t["ecu0"] if e.direction == "T"), payload_hex="zzzzzzzzzzzzzzzz")))

    def test_multi_frame_seq_wrap_canonical_order_passes(self):
        case = bv_cases.CaseSpec(
            case_id="multi_frame_wrap", description="2 ECUs with 3 frames/slot",
            ecus=(
                bv_cases.EcuSpec(ecu_id=0, name="ecu0", step_ms=1, can_period_ms=10, can_offset_ms=0, can_frames=3),
                bv_cases.EcuSpec(ecu_id=1, name="ecu1", step_ms=1, can_period_ms=10, can_offset_ms=1, can_frames=3),
            ),
        )
        tx0 = [bv_cases.TraceEvent("T", 0, None, 0x100, i, _make_payload_hex(0, i, i, word=w)) for i, w in enumerate((0xFF000000, 0x01000000, 0x00000000))]
        tx1 = [bv_cases.TraceEvent("T", 1, None, 0x101, i, _make_payload_hex(1, i, i, word=0x22)) for i in range(3)]
        rx0 = sorted([bv_cases.TraceEvent("R", e.tx_ms, e.tx_ms + 1, e.can_id, e.seq, e.payload_hex) for e in tx1], key=lambda ev: (ev.rx_ms, ev.tx_ms, ev.can_id, bv_verify._payload_u64_le(ev.payload_hex, "ecu0")))
        rx1 = sorted([bv_cases.TraceEvent("R", e.tx_ms, e.tx_ms + 1, e.can_id, e.seq, e.payload_hex) for e in tx0], key=lambda ev: (ev.rx_ms, ev.tx_ms, ev.can_id, bv_verify._payload_u64_le(ev.payload_hex, "ecu1")))
        summaries, _ = _synthesize_valid_traces(case, warmup_ms=0, measure_ms=10)
        bv_verify.verify_iteration_traces(case, 0, 10, summaries, {"ecu0": [*tx0, *rx0], "ecu1": [*tx1, *rx1]})


class TestBoundaryGuardsAndSummary(unittest.TestCase):
    def test_paused_or_paced_run_is_rejected(self):
        case = bv_cases.ALL_CASES["case_a_1ecu_1ms"]
        good = {
            "result": "passed", "findings": [],
            "timing": {"sim_ms": 260, "time_step_ms": 1, "wall_ms": 15, "paused_ms": 0, "paced_steps": 0},
            "participants": [{"name": "ecu0", "exit_code": 0, "control_link": {"state": "connected", "late_messages": 0}}],
        }
        bv_verify.validate_launcher_report(case, good, 260, 1)
        for mut in (
            lambda r: r["timing"].__setitem__("paused_ms", 10),
            lambda r: r["timing"].__setitem__("paced_steps", 1),
            lambda r: r["participants"].append({"name": "NetworkSimulator", "exit_code": 0, "control_link": {"state": "connected", "late_messages": 0}}),
            lambda r: r["timing"].pop("paused_ms"),
            lambda r: r["timing"].pop("paced_steps"),
            lambda r: r["participants"][0]["control_link"].pop("late_messages"),
        ):
            bad = copy.deepcopy(good)
            mut(bad)
            with self.assertRaises(bv_cases.VerificationError):
                bv_verify.validate_launcher_report(case, bad, 260, 1)

    def test_warmup_excluded_from_summary_and_sha_mismatch_rejected(self):
        case = bv_cases.ALL_CASES["case_a_1ecu_1ms"]
        summaries, _ = _synthesize_valid_traces(case, 50, 200)

        def make_iter(phase: str, idx: int, wall_ms: float, sha: str) -> dict:
            return {
                "index": idx, "phase": phase,
                "steady_state": {
                    "wall_ns": int(wall_ms * 1e6), "wall_ms": wall_ms, "window_skew_ns": 0,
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
        report = bv_report.build_case_report(case, 50, 200, 10, warmup_records=[make_iter("warmup", 0, 999.0, sha)],
                                             measured_records=[make_iter("measured", 0, 10.0, sha), make_iter("measured", 1, 12.0, sha)], last_ecu_summaries=summaries)
        self.assertEqual((report["summary"]["iteration_count"], report["summary"]["steady_state_wall_ms"]["median"], report["summary"]["steady_state_wall_ms"]["max"]), (2, 11.0, 12.0))
        with self.assertRaises(bv_cases.VerificationError):
            bv_report.build_case_report(case, 50, 200, 10, warmup_records=[make_iter("warmup", 0, 10.0, sha)],
                                        measured_records=[make_iter("measured", 0, 10.0, "c" * 64)], last_ecu_summaries=summaries)


class TestCrossPlatformProcessCpuAndControlMetrics(unittest.TestCase):
    def test_posix_wait4_darwin_rss_windows_nt_sigint_and_schema_ref(self):
        fake_ru = types.SimpleNamespace(ru_utime=0.125, ru_stime=0.025, ru_maxrss=10 * 1024 * 1024)

        class FakePopenPosix:
            def __init__(self, *a, **kw):
                self.pid, self.returncode = 4242, None

            def wait(self):
                raise AssertionError("Popen.wait() must not be called before os.wait4()")

        class FakePopenWin:
            def __init__(self, *a, **kw):
                self.pid, self.returncode = 777, None

            def wait(self):
                self.returncode = 0
                return 0

        with tempfile.TemporaryDirectory() as tmp:
            tdir = Path(tmp)
            with (
                mock.patch.object(bv_runner.subprocess, "Popen", FakePopenPosix),
                mock.patch.object(bv_runner.os, "name", "posix"),
                mock.patch.object(bv_runner.os, "wait4", return_value=(4242, 0, fake_ru), create=True) as mock_w4,
                mock.patch.object(bv_runner.os, "waitstatus_to_exitcode", return_value=0, create=True),
                mock.patch.object(bv_runner.sys, "platform", "darwin"),
            ):
                rc, _, cpu = bv_runner.run_launcher_with_rusage(["fake"], tdir, tdir / "out.json", tdir / "err.log")
            mock_w4.assert_called_once_with(4242, 0)
            self.assertEqual((rc, cpu["status"], cpu["total_ms"], cpu["max_rss_kb"]), (0, "available", 150.0, 10240))

            with mock.patch.object(bv_runner.subprocess, "Popen", FakePopenWin), mock.patch.object(bv_runner.os, "name", "nt"):
                rc_w, _, cpu_w = bv_runner.run_launcher_with_rusage(["fake"], tdir, tdir / "out.json", tdir / "err.log")
            self.assertEqual((rc_w, cpu_w["status"], cpu_w["total_ms"], cpu_w["max_rss_kb"]), (0, "unavailable", None, None))

            with (
                mock.patch.object(bv_runner.subprocess, "Popen", FakePopenPosix),
                mock.patch.object(bv_runner.os, "name", "posix"),
                mock.patch.object(bv_runner.os, "wait4", side_effect=KeyboardInterrupt, create=True),
                mock.patch.object(bv_runner.verify_common, "stop_group") as mock_stop,
                self.assertRaises(KeyboardInterrupt),
            ):
                bv_runner.run_launcher_with_rusage(["fake"], tdir, tdir / "out.json", tdir / "err.log")
            mock_stop.assert_called_once()

        with mock.patch.object(bv_report.os.path, "relpath", side_effect=ValueError("different mounts")):
            self.assertTrue(bv_report.schema_ref_for_output(Path("/other/drive/report.json")).endswith("schema/benchmark-report.schema.json"))

    def test_control_metrics_feature_detection_and_validation(self):
        self.assertTrue(bv_verify.launcher_supports_control_metrics({"features": ["control-metrics"], "formats": {"control_metrics": 1}}))
        self.assertFalse(bv_verify.launcher_supports_control_metrics({"features": ["control-server"], "formats": {"run": 2}}))

        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "cm.json"
            good = {
                "vehicle_sil_control_metrics": 1, "status": "available", "unavailable_reason": None,
                "source": {"transport": "silkit", "collector": "HubTransport::stats", "scope": "cumulative_hub_transport_lifetime", "collection_point": "before_transport_close"},
                "counters": {"messages": 100, "bytes": 12000, "handler_calls": 110, "handler_time_ns": 500000, "max_handler_time_ns": 12000, "hellos": 5, "last_words": 5, "late_messages": 0, "undecodable": 0, "unknown": 0, "refused_hellos": 0},
            }
            p.write_text(json.dumps(good), encoding="utf-8")
            self.assertEqual(bv_verify.parse_and_validate_control_metrics(p, require_available=True)["counters"]["handler_time_ns"], 500000)

            for reason in bv_cases.ISSUE1_UNAVAILABLE_REASONS:
                unavail = {**good, "status": "unavailable", "unavailable_reason": reason, "source": {**good["source"], "collection_point": None}, "counters": None}
                p.write_text(json.dumps(unavail), encoding="utf-8")
                self.assertEqual(bv_verify.parse_and_validate_control_metrics(p, require_available=False)["unavailable_reason"], reason)
                with self.assertRaises(bv_cases.VerificationError):
                    bv_verify.parse_and_validate_control_metrics(p, require_available=True)

            for field, val in (("max_handler_time_ns", 600000), ("late_messages", 1)):
                bad = copy.deepcopy(good)
                bad["counters"][field] = val
                p.write_text(json.dumps(bad), encoding="utf-8")
                with self.assertRaises(bv_cases.VerificationError):
                    bv_verify.parse_and_validate_control_metrics(p, require_available=True)


if __name__ == "__main__":
    unittest.main(verbosity=2)
