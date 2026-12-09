# SPDX-License-Identifier: MIT
"""Schema and runtime contract tests for control metrics and benchmark reports."""

from __future__ import annotations

import copy
import json
import re
import subprocess
import tempfile
import unittest
from pathlib import Path
import sys

_SCHEMA_TESTS_DIR = str(Path(__file__).resolve().parent)
if _SCHEMA_TESTS_DIR not in sys.path:
    sys.path.insert(0, _SCHEMA_TESTS_DIR)

from _schema_support import (
    BENCHMARK_REPORT,
    CONTROL_METRICS,
    EXAMPLE_DIR,
    LAUNCH,
    ROOT,
    needs_launcher,
    problems,
)


class ControlMetricsSchema(unittest.TestCase):
    maxDiff = None

    @staticmethod
    def _sample_available() -> dict:
        return {
            "vehicle_sil_control_metrics": 1,
            "vehicle_sil": "0.4.0",
            "file": "simulation.yaml",
            "variant": None,
            "status": "available",
            "unavailable_reason": None,
            "source": {
                "transport": "silkit",
                "collector": "HubTransport::stats",
                "scope": "cumulative_hub_transport_lifetime",
                "collection_point": "before_transport_close",
            },
            "run": {
                "result": "passed",
                "end": "completed",
                "simulation": "reached_stop_at",
                "ok": True,
                "sim_ms": 1000,
                "wall_ms": 42,
                "time_step_ms": 1,
                "interrupted_by": None,
            },
            "counters": {
                "messages": 5000,
                "bytes": 412340,
                "handler_calls": 5015,
                "handler_time_ns": 18423900,
                "max_handler_time_ns": 148200,
                "hellos": 5,
                "last_words": 5,
                "late_messages": 0,
                "undecodable": 0,
                "unknown": 0,
                "refused_hellos": 0,
            },
        }

    @staticmethod
    def _sample_unavailable(reason: str = "setup_failed", *, result: str | None = "setup_failed",
                            end: str | None = "setup_failed", simulation: str | None = "not_started",
                            ok: bool = False, time_step_ms: int | None = 10,
                            interrupted_by: str | None = None) -> dict:
        return {
            "vehicle_sil_control_metrics": 1,
            "vehicle_sil": "0.4.0",
            "file": "simulation.yaml",
            "variant": None,
            "status": "unavailable",
            "unavailable_reason": reason,
            "source": {
                "transport": "silkit",
                "collector": "HubTransport::stats",
                "scope": "cumulative_hub_transport_lifetime",
                "collection_point": None,
            },
            "run": {
                "result": result,
                "end": end,
                "simulation": simulation,
                "ok": ok,
                "sim_ms": None,
                "wall_ms": None,
                "time_step_ms": time_step_ms,
                "interrupted_by": interrupted_by,
            },
            "counters": None,
        }

    def test_every_key_is_described_and_required(self):
        for where, node in (
            ("", CONTROL_METRICS),
            ("source.", CONTROL_METRICS["properties"]["source"]),
            ("run.", CONTROL_METRICS["properties"]["run"]),
            ("counters.", CONTROL_METRICS["definitions"]["counters"]),
        ):
            props = node["properties"]
            for key, value in props.items():
                self.assertTrue(value.get("description"), f"control-metrics.schema.json: {where}{key} has no description")
            optional = set(props) - set(node.get("required", []))
            self.assertEqual(optional, set(), f"control-metrics.schema.json: {where or 'top'} does not require {sorted(optional)}")

    def test_valid_available_and_unavailable_variants(self):
        self.assertEqual(problems(CONTROL_METRICS, self._sample_available()), [])

        not_started = self._sample_available()
        not_started["run"].update(result="failed", end="failed", simulation="not_started", ok=False, sim_ms=None, wall_ms=None)
        self.assertEqual(problems(CONTROL_METRICS, not_started), [])

        unavailable_cases = [
            self._sample_unavailable("unreadable", result="unreadable", end=None, simulation=None, time_step_ms=None),
            self._sample_unavailable("check_failed", result="check_failed", end=None, simulation=None, time_step_ms=None),
            self._sample_unavailable("stopped_before_setup", result="stopped", end="stopped", ok=True, interrupted_by="stop command"),
            self._sample_unavailable("interrupted_before_setup", result="interrupted", end="interrupted", interrupted_by="SIGINT"),
            self._sample_unavailable("setup_failed"),
            self._sample_unavailable("internal_error", result=None, end=None, simulation=None, time_step_ms=None),
        ]
        for sample in unavailable_cases:
            self.assertEqual(problems(CONTROL_METRICS, sample), [],
                             f"valid unavailable variant rejected: {sample['unavailable_reason']}")

        close_timeout_unavail = self._sample_unavailable(
            "internal_error", result="passed", end="completed", simulation="reached_stop_at", ok=True, time_step_ms=10)
        close_timeout_unavail["run"].update(sim_ms=1000, wall_ms=42)
        self.assertEqual(problems(CONTROL_METRICS, close_timeout_unavail), [],
                         "valid post-run close-timeout unavailable report rejected")

    def test_invalid_samples_are_rejected(self):
        def check_invalid(sample: dict, what: str):
            self.assertNotEqual(problems(CONTROL_METRICS, sample), [], f"schema accepted invalid sample: {what}")

        bad_ver = self._sample_available()
        bad_ver["vehicle_sil_control_metrics"] = 2
        check_invalid(bad_ver, "wrong format version")

        neg_counter = self._sample_available()
        neg_counter["counters"]["handler_time_ns"] = -1
        check_invalid(neg_counter, "negative handler_time_ns")

        neg_messages = self._sample_available()
        neg_messages["counters"]["messages"] = -1
        check_invalid(neg_messages, "negative messages")

        avail_null_counters = self._sample_available()
        avail_null_counters["counters"] = None
        check_invalid(avail_null_counters, "available with null counters")

        avail_with_reason = self._sample_available()
        avail_with_reason["unavailable_reason"] = "setup_failed"
        check_invalid(avail_with_reason, "available with non-null unavailable_reason")

        avail_null_point = self._sample_available()
        avail_null_point["source"]["collection_point"] = None
        check_invalid(avail_null_point, "available with null collection_point")

        avail_null_result = self._sample_available()
        avail_null_result["run"]["result"] = None
        check_invalid(avail_null_result, "available with null run.result")

        avail_null_end = self._sample_available()
        avail_null_end["run"]["end"] = None
        check_invalid(avail_null_end, "available with null run.end")

        avail_null_sim = self._sample_available()
        avail_null_sim["run"]["simulation"] = None
        check_invalid(avail_null_sim, "available with null run.simulation")

        avail_pre_result = self._sample_available()
        avail_pre_result["run"]["result"] = "setup_failed"
        check_invalid(avail_pre_result, "available with pre-transport run.result")

        avail_pre_end = self._sample_available()
        avail_pre_end["run"]["end"] = "setup_failed"
        check_invalid(avail_pre_end, "available with pre-transport run.end")

        avail_not_started_sim_ms = self._sample_available()
        avail_not_started_sim_ms["run"].update(result="failed", end="failed", simulation="not_started", ok=False, sim_ms=0, wall_ms=None)
        check_invalid(avail_not_started_sim_ms, "available + not_started with non-null sim_ms")

        avail_not_started_wall_ms = self._sample_available()
        avail_not_started_wall_ms["run"].update(result="failed", end="failed", simulation="not_started", ok=False, sim_ms=None, wall_ms=0)
        check_invalid(avail_not_started_wall_ms, "available + not_started with non-null wall_ms")

        unavail_zero_counters = self._sample_unavailable("setup_failed")
        unavail_zero_counters["counters"] = {k: 0 for k in self._sample_available()["counters"]}
        check_invalid(unavail_zero_counters, "unavailable with zero-filled counters")

        unavail_null_reason = self._sample_unavailable("setup_failed")
        unavail_null_reason["unavailable_reason"] = None
        check_invalid(unavail_null_reason, "unavailable with null unavailable_reason")

        unavail_with_point = self._sample_unavailable("setup_failed")
        unavail_with_point["source"]["collection_point"] = "before_transport_close"
        check_invalid(unavail_with_point, "unavailable with before_transport_close collection_point")

        unavail_with_sim_ms = self._sample_unavailable("setup_failed")
        unavail_with_sim_ms["run"]["sim_ms"] = 0
        check_invalid(unavail_with_sim_ms, "unavailable with non-null sim_ms")

        unavail_with_wall_ms = self._sample_unavailable("setup_failed")
        unavail_with_wall_ms["run"]["wall_ms"] = 0
        check_invalid(unavail_with_wall_ms, "unavailable with non-null wall_ms")

        unavail_null_sim_with_sim_ms = self._sample_unavailable("unreadable")
        unavail_null_sim_with_sim_ms["run"]["sim_ms"] = 0
        check_invalid(unavail_null_sim_with_sim_ms, "unavailable unreadable (simulation: null) with non-null sim_ms")

        unavail_null_sim_with_wall_ms = self._sample_unavailable("unreadable")
        unavail_null_sim_with_wall_ms["run"]["wall_ms"] = 0
        check_invalid(unavail_null_sim_with_wall_ms, "unavailable unreadable (simulation: null) with non-null wall_ms")

        zero_step = self._sample_available()
        zero_step["run"]["time_step_ms"] = 0
        check_invalid(zero_step, "time_step_ms == 0")

        missing_counter = self._sample_available()
        missing_counter["counters"].pop("max_handler_time_ns")
        check_invalid(missing_counter, "missing counter field")

        # Forward compatibility: unknown keys are allowed.
        extra = self._sample_available()
        extra["extra_future_key"] = True
        extra["counters"]["future_counter"] = 1
        self.assertEqual(problems(CONTROL_METRICS, extra), [])

    def test_doc_examples_are_valid(self):
        block_re = re.compile(r"```json\n(.*?)\n```", re.DOTALL)
        for rel in ("docs/simulation-run.md", "docs/ja/simulation-run.md"):
            text = (ROOT / rel).read_text(encoding="utf-8")
            blocks = [m.group(1) for m in block_re.finditer(text) if '"vehicle_sil_control_metrics"' in m.group(1)]
            self.assertGreaterEqual(len(blocks), 1, f"{rel} has no vehicle_sil_control_metrics JSON example")
            for block in blocks:
                data = json.loads(block)
                self.assertEqual(problems(CONTROL_METRICS, data), [],
                                 f"documented control-metrics JSON example in {rel} failed schema validation")


@needs_launcher
class ControlMetricsOfARun(unittest.TestCase):
    maxDiff = None

    def test_live_available_and_unavailable_reports_are_valid(self):
        example = Path(EXAMPLE_DIR)
        with tempfile.TemporaryDirectory(prefix="vehicle-sil-control-metrics-") as directory:
            ok_out = Path(directory) / "ok.metrics.json"
            proc = subprocess.run([LAUNCH, "run", "simulation.yaml", "--stop-at-ms", "100",
                                   "--control-metrics", str(ok_out)], cwd=example, capture_output=True, text=True,
                                  encoding="utf-8", stdin=subprocess.DEVNULL, timeout=120)
            self.assertEqual(proc.returncode, 0, f"run --control-metrics failed:\n{proc.stdout[-2000:]}\n{proc.stderr[-2000:]}")
            data = json.loads(ok_out.read_text(encoding="utf-8"))
            self.assertEqual(problems(CONTROL_METRICS, data), [],
                             "live available control-metrics output failed schema/control-metrics.schema.json")
            self.assertEqual(data["status"], "available")
            self.assertIsNone(data["unavailable_reason"])
            c = data["counters"]
            self.assertGreater(c["messages"], 0)
            self.assertGreater(c["bytes"], 0)
            self.assertGreaterEqual(c["handler_calls"], c["messages"])
            self.assertGreaterEqual(c["handler_time_ns"], c["max_handler_time_ns"])
            self.assertGreaterEqual(c["max_handler_time_ns"], 0)

            bad_out = Path(directory) / "unreadable.metrics.json"
            proc_bad = subprocess.run([LAUNCH, "run", "does_not_exist.yaml", "--control-metrics", str(bad_out)],
                                      cwd=example, capture_output=True, text=True, encoding="utf-8",
                                      stdin=subprocess.DEVNULL, timeout=60)
            self.assertEqual(proc_bad.returncode, 3)
            bad_data = json.loads(bad_out.read_text(encoding="utf-8"))
            self.assertEqual(problems(CONTROL_METRICS, bad_data), [],
                             "live unavailable control-metrics output failed schema/control-metrics.schema.json")
            self.assertEqual(bad_data["status"], "unavailable")
            self.assertEqual(bad_data["unavailable_reason"], "unreadable")
            self.assertIsNone(bad_data["counters"])


class BenchmarkReportSchema(unittest.TestCase):
    maxDiff = None

    @staticmethod
    def _sample_report() -> dict:
        target_flags = {
            "compiler_id": "GNU",
            "compiler_version": "14.2.0",
            "compiler_banner": "g++ (GCC) 14.2.0",
            "optimization_flags": ["-O3"],
            "effective_opt_level": "-O3",
            "codegen_and_defines": ["-DNDEBUG"],
            "sanitizers": [],
            "ndebug": True,
        }
        return {
            "$schema": "../schema/benchmark-report.schema.json",
            "vehicle_sil_benchmark": 1,
            "generated_at_utc": "2026-11-27T01:00:00Z",
            "execution_backend": "silkit_coordinated_multiprocess",
            "interpretation_contract": {
                "local_bench_substitutable": False,
                "process_count_equals_participant_count_assumed": False,
                "wall_cpu_handler_summable": False,
                "notes": [
                    "Coordinated SIL Kit multi-process results cannot be substituted by LocalBench.",
                    "ecu_count, silkit_participant_count, and os_process_count are distinct quantities.",
                    "steady_state.wall_ms, process_cpu.*, and handler_time_ns must never be summed.",
                    "Canonical cases use silkit_trivial CAN with network_simulator: null.",
                ],
            },
            "provenance": {
                "repo": {
                    "git_commit": "0" * 40,
                    "git_dirty": False,
                    "vehicle_sil_version": "0.4.0",
                    "launcher_features": ["control-metrics"],
                },
                "build": {
                    "build_dir": "build/linux-gcc-release",
                    "cmake_build_type": "Release",
                    "flags_source": "compile_commands.json",
                    "flags_warning": None,
                    "targets": {
                        "vehicle_sil_launch": copy.deepcopy(target_flags),
                        "vehicle_sil_core": copy.deepcopy(target_flags),
                        "vehicle_sil_bench_ecu": copy.deepcopy(target_flags),
                    },
                    "bench_ecu_build_info": {
                        "compiler_id": "GNU",
                        "compiler_version": "14.2.0",
                        "ndebug": True,
                        "optimize_macro": 1,
                        "sanitizers": [],
                    },
                },
                "dependencies": {
                    "sil_kit": {
                        "submodule_commit": "1" * 40,
                        "tag": "v5.0.8",
                        "patches": [{"name": "0001-example.patch", "sha256": "a" * 64}],
                        "static_linked": False,
                    },
                    "control_server_built": False,
                },
                "host": {
                    "os": "Linux",
                    "os_release": "6.12.0",
                    "arch": "x86_64",
                    "cpu_model": "Test CPU",
                    "cpu_logical_count": 8,
                    "python_version": "3.13.0",
                },
            },
            "run_options": {
                "profile": "smoke",
                "warmup_iterations": 0,
                "measured_iterations": 1,
                "control_metrics_mode": "auto",
                "busy_machine_wait": False,
            },
            "cases": [
                {
                    "id": "case_c_5ecu_mixed",
                    "description": "5 ECUs mixed rates (10 ms x 1 + 1 ms x 4)",
                    "topology": {
                        "ecu_count": 5,
                        "silkit_participant_count": 6,
                        "os_process_count": 6,
                        "silkit_registry_hosted_in": "vehicle_sil_launch",
                        "controller_hosted_in": "vehicle_sil_launch",
                        "ecus": [
                            {
                                "name": "ecu0",
                                "step_ms": 10,
                                "configured_sample_period_ms": 10,
                                "effective_sample_period_ms": 10,
                                "sample_every_step_active": False,
                                "can_period_ms": 10,
                                "can_offset_ms": 0,
                            }
                        ],
                    },
                    "workload": {
                        "speed": "max",
                        "time_step_ms_configured": None,
                        "time_step_ms_resolved": 1,
                        "warmup_sim_ms": 50,
                        "measure_sim_ms": 200,
                        "tail_sim_ms": 10,
                        "stop_at_ms": 260,
                        "declared_vars_per_ecu": 250,
                        "wire_vars_per_ecu": 254,
                        "step_work": 0,
                        "scenario": None,
                        "communication_load": {
                            "can_network": "BENCH_CAN",
                            "can_simulation_mode": "silkit_trivial",
                            "network_simulator": None,
                            "can_tx_frames_per_sim_s": 500,
                            "can_rx_frames_per_sim_s": 2000,
                            "control_samples_per_sim_s": 500,
                        },
                    },
                    "measurement_boundaries": {
                        "steady_state_window_sim_ms": [50, 250],
                        "excluded_from_steady_state": ["setup", "warmup_iterations", "in_run_warmup_0_to_50ms", "tail_250_to_260ms", "hold_paused", "shutdown"],
                    },
                    "warmup_iterations": [],
                    "iterations": [
                        {
                            "index": 0,
                            "phase": "measured",
                            "steady_state": {
                                "wall_ns": 12_500_000,
                                "wall_ms": 12.5,
                                "window_skew_ns": 1000,
                                "virtual_to_realtime_ratio": 16.0,
                                "completed_steps": {
                                    "controller_window_steps": 200,
                                    "ecu_window_steps_total": 820,
                                    "ecu_window_steps_by_participant": {"ecu0": 20},
                                },
                                "app_messages": {
                                    "tx_in_window": 100,
                                    "rx_in_window": 400,
                                    "tx_total": 125,
                                    "rx_total": 500,
                                    "tx_dropped": 0,
                                    "rx_dropped": 0,
                                },
                            },
                            "non_steady_state": {
                                "total_process_wall_ms": 80.0,
                                "launcher_run_wall_ms": 18.0,
                                "setup_and_shutdown_wall_ms": 62.0,
                                "paused_ms": 0,
                            },
                            "process_cpu": {
                                "ecu_steady_state": {
                                    "status": "available",
                                    "reason": None,
                                    "interval": "steady_state_window",
                                    "window_sim_ms": [50, 250],
                                    "target_processes": ["ecu0"],
                                    "excludes": ["vehicle_sil_launch"],
                                    "user_ms": 4.0,
                                    "sys_ms": 1.0,
                                    "total_ms": 5.0,
                                    "per_process": [
                                        {"name": "ecu0", "status": "available", "reason": None, "user_ms": 4.0, "sys_ms": 1.0, "total_ms": 5.0}
                                    ],
                                },
                                "launcher_tree_total": {
                                    "status": "unavailable",
                                    "reason": "os.wait4 not available on this platform",
                                    "interval": "full_process_lifetime",
                                    "includes_non_steady_state": True,
                                    "target_processes": ["vehicle_sil_launch", "<reaped_children>"],
                                    "user_ms": None,
                                    "sys_ms": None,
                                    "total_ms": None,
                                    "max_rss_kb": None,
                                },
                            },
                            "control_transport_metrics": {
                                "status": "unavailable",
                                "unavailable_reason": "stopped_before_setup",
                                "source": None,
                                "counters": None,
                            },
                            "determinism": {
                                "verified": True,
                                "output_sha256": "b" * 64,
                                "comm_trace_sha256": "c" * 64,
                                "comm_events_verified": 625,
                            },
                            "environment_noise": {
                                "waited_s": 0.0,
                                "others_before": [],
                                "others_after": [],
                                "load1_before": None,
                                "load1_after": None,
                            },
                        }
                    ],
                    "summary": {
                        "iteration_count": 1,
                        "steady_state_wall_ms": {"median": 12.5, "min": 12.5, "max": 12.5, "iqr": 0.0},
                        "virtual_to_realtime_ratio": {"median": 16.0, "min": 16.0, "max": 16.0},
                        "ecu_steady_state_cpu_ms": {"status": "available", "median": 5.0, "min": 5.0, "max": 5.0},
                        "launcher_tree_cpu_ms": {"status": "unavailable", "median": None, "min": None, "max": None},
                        "control_transport_metrics": {
                            "status": "unavailable",
                            "scope": None,
                            "handler_time_ns": None,
                            "max_handler_time_ns": None,
                            "messages": None,
                            "bytes": None,
                            "handler_calls": None,
                        },
                        "determinism": {
                            "all_iterations_identical": True,
                            "output_sha256": "b" * 64,
                            "comm_trace_sha256": "c" * 64,
                        },
                    },
                }
            ],
        }

    def test_valid_sample_and_invalid_mutations(self):
        good = self._sample_report()
        self.assertEqual(problems(BENCHMARK_REPORT, good), [])

        def mutate(fn) -> list[str]:
            data = copy.deepcopy(good)
            fn(data)
            return problems(BENCHMARK_REPORT, data)

        # Anti-misinterpretation contracts must be strictly enforced.
        self.assertNotEqual(mutate(lambda d: d["interpretation_contract"].update(local_bench_substitutable=True)), [])
        self.assertNotEqual(mutate(lambda d: d["interpretation_contract"].update(wall_cpu_handler_summable=True)), [])
        self.assertNotEqual(mutate(lambda d: d.update(execution_backend="local_bench")), [])
        # Trivial CAN / NetworkSimulator provenance must be enforced.
        self.assertNotEqual(
            mutate(lambda d: d["cases"][0]["workload"]["communication_load"].update(can_simulation_mode="netsim")), []
        )
        self.assertNotEqual(
            mutate(lambda d: d["cases"][0]["workload"]["communication_load"].update(network_simulator="NetworkSimulator")),
            [],
        )
        # Conditional unavailable -> null rules must reject false 0.
        self.assertNotEqual(
            mutate(lambda d: d["cases"][0]["iterations"][0]["process_cpu"]["launcher_tree_total"].update(total_ms=0.0)),
            [],
        )
        self.assertNotEqual(
            mutate(lambda d: d["cases"][0]["summary"]["launcher_tree_cpu_ms"].update(median=0.0)),
            [],
        )
        # flags_source == "unavailable" must force null target opt/flags.
        self.assertNotEqual(
            mutate(lambda d: d["provenance"]["build"].update(flags_source="unavailable")),
            [],
        )
        # ecu_steady_state == "available" must reject unavailable per_process entries.
        self.assertNotEqual(
            mutate(
                lambda d: d["cases"][0]["iterations"][0]["process_cpu"]["ecu_steady_state"]["per_process"][0].update(
                    status="unavailable", reason="err", user_ms=None, sys_ms=None, total_ms=None
                )
            ),
            [],
        )
        # Phase const enforcement on warmup_iterations vs iterations.
        self.assertNotEqual(
            mutate(lambda d: d["cases"][0]["iterations"][0].update(phase="warmup")),
            [],
        )
        self.assertNotEqual(
            mutate(
                lambda d: d["cases"][0]["warmup_iterations"].append(
                    copy.deepcopy(d["cases"][0]["iterations"][0])
                )
            ),
            [],
        )
        # Dropped CAN counters must always be 0 on verified benchmark reports.
        self.assertNotEqual(
            mutate(lambda d: d["cases"][0]["iterations"][0]["steady_state"]["app_messages"].update(tx_dropped=1)),
            [],
        )
        self.assertNotEqual(
            mutate(lambda d: d["cases"][0]["iterations"][0]["steady_state"]["app_messages"].update(rx_dropped=1)),
            [],
        )
        # Unknown properties must be refused.
        self.assertNotEqual(mutate(lambda d: d.update(extra_field=123)), [])

    def test_generated_report_from_benchmark_vtime_is_valid(self):
        scripts_dir = str(ROOT / "scripts")
        added = scripts_dir not in sys.path
        if added:
            sys.path.insert(0, scripts_dir)
        try:
            from _benchmark_vtime import cases as bv_cases
            from _benchmark_vtime import provenance as bv_prov
            from _benchmark_vtime import report as bv_report
        finally:
            if added and scripts_dir in sys.path:
                sys.path.remove(scripts_dir)

        case = bv_cases.ALL_CASES["case_a_1ecu_1ms"]
        ecu_summary = {
            "name": "ecu0",
            "configured_sample_period_ms": 10,
            "effective_sample_period_ms": 10,
            "sample_every_step_active": False,
        }

        def make_iter(phase: str, idx: int) -> dict:
            return {
                "index": idx,
                "phase": phase,
                "steady_state": {
                    "wall_ns": 10_000_000,
                    "wall_ms": 10.0,
                    "window_skew_ns": 0,
                    "virtual_to_realtime_ratio": 20.0,
                    "completed_steps": {
                        "controller_window_steps": 200,
                        "ecu_window_steps_total": 200,
                        "ecu_window_steps_by_participant": {"ecu0": 200},
                    },
                    "app_messages": {
                        "tx_in_window": 20,
                        "rx_in_window": 0,
                        "tx_total": 25,
                        "rx_total": 0,
                        "tx_dropped": 0,
                        "rx_dropped": 0,
                    },
                },
                "non_steady_state": {
                    "total_process_wall_ms": 40.0,
                    "launcher_run_wall_ms": 12.0,
                    "setup_and_shutdown_wall_ms": 28.0,
                    "paused_ms": 0,
                },
                "process_cpu": {
                    "ecu_steady_state": {
                        "status": "available",
                        "reason": None,
                        "interval": "steady_state_window",
                        "window_sim_ms": [50, 250],
                        "target_processes": ["ecu0"],
                        "excludes": ["vehicle_sil_launch"],
                        "user_ms": 3.0,
                        "sys_ms": 1.0,
                        "total_ms": 4.0,
                        "per_process": [
                            {"name": "ecu0", "status": "available", "reason": None, "user_ms": 3.0, "sys_ms": 1.0, "total_ms": 4.0}
                        ],
                    },
                    "launcher_tree_total": {
                        "status": "unavailable",
                        "reason": "os.wait4 not available on this platform",
                        "interval": "full_process_lifetime",
                        "includes_non_steady_state": True,
                        "target_processes": ["vehicle_sil_launch", "<reaped_children>"],
                        "user_ms": None,
                        "sys_ms": None,
                        "total_ms": None,
                        "max_rss_kb": None,
                    },
                },
                "control_transport_metrics": {
                    "status": "unavailable",
                    "unavailable_reason": "stopped_before_setup",
                    "source": None,
                    "counters": None,
                },
                "determinism": {
                    "verified": True,
                    "output_sha256": "a" * 64,
                    "comm_trace_sha256": "b" * 64,
                    "comm_events_verified": 25,
                },
                "environment_noise": {
                    "waited_s": 0.0,
                    "others_before": [],
                    "others_after": [],
                    "load1_before": None,
                    "load1_after": None,
                },
            }

        case_rep = bv_report.build_case_report(
            case,
            50,
            200,
            10,
            warmup_records=[make_iter("warmup", 0)],
            measured_records=[make_iter("measured", 0), make_iter("measured", 1)],
            last_ecu_summaries={"ecu0": ecu_summary},
        )
        build_prov, _ = bv_prov.extract_build_provenance(None, None, is_windows=False)
        generated = {
            "$schema": "../schema/benchmark-report.schema.json",
            "vehicle_sil_benchmark": bv_cases.BENCHMARK_FORMAT_VERSION,
            "generated_at_utc": "2026-11-27T01:00:00Z",
            "execution_backend": "silkit_coordinated_multiprocess",
            "interpretation_contract": {
                "local_bench_substitutable": False,
                "process_count_equals_participant_count_assumed": False,
                "wall_cpu_handler_summable": False,
                "notes": list(bv_cases.INTERPRETATION_NOTES),
            },
            "provenance": {
                "repo": {"git_commit": None, "git_dirty": None, "vehicle_sil_version": "0.4.0", "launcher_features": []},
                "build": build_prov,
                "dependencies": {
                    "sil_kit": {"submodule_commit": None, "tag": None, "patches": [], "static_linked": None},
                    "control_server_built": False,
                },
                "host": bv_prov._collect_host_provenance(),
            },
            "run_options": {
                "profile": "smoke",
                "warmup_iterations": 1,
                "measured_iterations": 2,
                "control_metrics_mode": "auto",
                "busy_machine_wait": False,
            },
            "cases": [case_rep],
        }
        self.assertEqual(problems(BENCHMARK_REPORT, generated), [])

        # Ambiguous compile_commands.json (both partial and all-targets -> unavailable with non-null warning)
        # must also conform to schema/benchmark-report.schema.json.
        with tempfile.TemporaryDirectory() as tmp:
            bdir = Path(tmp)
            cc_partial = [
                {"directory": tmp, "file": f"{tmp}/tools/launch/main.cpp", "command": "/usr/bin/g++ -O3 -DNDEBUG -c main.cpp"},
                {"directory": tmp, "file": f"{tmp}/tools/launch/main.cpp", "command": "/usr/bin/g++ -O0 -c main.cpp"},
                {"directory": tmp, "file": f"{tmp}/libs/core/src/participant_runtime.cpp", "command": "/usr/bin/g++ -O3 -DNDEBUG -c pr.cpp"},
                {"directory": tmp, "file": f"{tmp}/tools/bench_ecu/main.cpp", "command": "/usr/bin/g++ -O3 -DNDEBUG -c main.cpp"},
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc_partial), encoding="utf-8")
            (bdir / "CMakeCache.txt").write_text("CMAKE_BUILD_TYPE:STRING=Release\n", encoding="utf-8")
            partial_prov, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=False)
            self.assertEqual(partial_prov["flags_source"], "compile_commands.json")
            self.assertIsNotNone(partial_prov["flags_warning"])
            partial_report = copy.deepcopy(generated)
            partial_report["provenance"]["build"] = partial_prov
            self.assertEqual(problems(BENCHMARK_REPORT, partial_report), [])

            cc_all_ambiguous = [
                {"directory": tmp, "file": f"{tmp}/tools/launch/main.cpp", "command": "/usr/bin/g++ -O3 -DNDEBUG -c main.cpp"},
                {"directory": tmp, "file": f"{tmp}/tools/launch/main.cpp", "command": "/usr/bin/g++ -O0 -c main.cpp"},
                {"directory": tmp, "file": f"{tmp}/libs/core/src/participant_runtime.cpp", "command": "/usr/bin/g++ -O3 -DNDEBUG -c pr.cpp"},
                {"directory": tmp, "file": f"{tmp}/libs/core/src/participant_runtime.cpp", "command": "/usr/bin/g++ -O0 -c pr.cpp"},
                {"directory": tmp, "file": f"{tmp}/tools/bench_ecu/main.cpp", "command": "/usr/bin/g++ -O3 -DNDEBUG -c main.cpp"},
                {"directory": tmp, "file": f"{tmp}/tools/bench_ecu/main.cpp", "command": "/usr/bin/g++ -O0 -c main.cpp"},
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc_all_ambiguous), encoding="utf-8")
            all_amb_prov, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=False)
            self.assertEqual(all_amb_prov["flags_source"], "unavailable")
            self.assertIsNotNone(all_amb_prov["flags_warning"])
            all_amb_report = copy.deepcopy(generated)
            all_amb_report["provenance"]["build"] = all_amb_prov
            self.assertEqual(problems(BENCHMARK_REPORT, all_amb_report), [])

            # Missing @response_file entries (both all-unreadable -> unavailable and partial -> compile_commands.json)
            # must also conform to schema/benchmark-report.schema.json.
            cc_all_unreadable_rsp = [
                {"directory": tmp, "file": f"{tmp}/tools/launch/main.cpp", "command": "/usr/bin/g++ @debug.rsp -c main.cpp"},
                {"directory": tmp, "file": f"{tmp}/tools/launch/main.cpp", "command": "/usr/bin/g++ @release.rsp -c main.cpp"},
                {"directory": tmp, "file": f"{tmp}/libs/core/src/participant_runtime.cpp", "command": "/usr/bin/g++ @debug.rsp -c pr.cpp"},
                {"directory": tmp, "file": f"{tmp}/libs/core/src/participant_runtime.cpp", "command": "/usr/bin/g++ @release.rsp -c pr.cpp"},
                {"directory": tmp, "file": f"{tmp}/tools/bench_ecu/main.cpp", "command": "/usr/bin/g++ @debug.rsp -c main.cpp"},
                {"directory": tmp, "file": f"{tmp}/tools/bench_ecu/main.cpp", "command": "/usr/bin/g++ @release.rsp -c main.cpp"},
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc_all_unreadable_rsp), encoding="utf-8")
            all_rsp_prov, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=False)
            self.assertEqual(all_rsp_prov["flags_source"], "unavailable")
            self.assertIsNotNone(all_rsp_prov["flags_warning"])
            all_rsp_report = copy.deepcopy(generated)
            all_rsp_report["provenance"]["build"] = all_rsp_prov
            self.assertEqual(problems(BENCHMARK_REPORT, all_rsp_report), [])

            cc_partial_unreadable_rsp = [
                {"directory": tmp, "file": f"{tmp}/tools/launch/main.cpp", "command": "/usr/bin/g++ @missing.rsp -c main.cpp"},
                {"directory": tmp, "file": f"{tmp}/libs/core/src/participant_runtime.cpp", "command": "/usr/bin/g++ -O3 -DNDEBUG -c pr.cpp"},
                {"directory": tmp, "file": f"{tmp}/tools/bench_ecu/main.cpp", "command": "/usr/bin/g++ -O3 -DNDEBUG -c main.cpp"},
            ]
            (bdir / "compile_commands.json").write_text(json.dumps(cc_partial_unreadable_rsp), encoding="utf-8")
            partial_rsp_prov, _ = bv_prov.extract_build_provenance(bdir, None, is_windows=False)
            self.assertEqual(partial_rsp_prov["flags_source"], "compile_commands.json")
            self.assertIsNotNone(partial_rsp_prov["flags_warning"])
            partial_rsp_report = copy.deepcopy(generated)
            partial_rsp_report["provenance"]["build"] = partial_rsp_prov
            self.assertEqual(problems(BENCHMARK_REPORT, partial_rsp_report), [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
