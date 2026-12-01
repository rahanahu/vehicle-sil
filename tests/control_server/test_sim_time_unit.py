# SPDX-License-Identifier: MIT
"""Unit tests for `SimTime` (`sim_time.py`) and `check_config` / `CheckResult` (`check.py`).

Standard library only (runs under `python -S`, no gRPC or C++ build required).
"""
from __future__ import annotations

import json
import math
import os
import pathlib
import stat
import subprocess
import sys
import tempfile
import unittest

_REPO_ROOT = pathlib.Path(__file__).resolve().parents[2]
_PYTHON_DIR = _REPO_ROOT / "python"
if str(_PYTHON_DIR) not in sys.path:
    sys.path.insert(0, str(_PYTHON_DIR))

from vehicle_sil_control import CheckResult, LaunchError, SimTime, check_config, ms, ns, s  # noqa: E402
from vehicle_sil_control.sim_time import require_sim_time  # noqa: E402


class SimTimeUnitTest(unittest.TestCase):
    def test_not_int_subclass_and_immutable_slots(self) -> None:
        t = ms(500)
        self.assertIsInstance(t, SimTime)
        self.assertFalse(issubclass(SimTime, int))
        self.assertFalse(isinstance(t, int))
        self.assertFalse(hasattr(t, "__dict__"))
        with self.assertRaises(AttributeError):
            t.ns = 0  # type: ignore[misc]

    def test_factories_and_conversions(self) -> None:
        self.assertEqual(ns(0), SimTime(0))
        self.assertEqual(ms(500), s(0.5))
        self.assertEqual(ms(500), ns(500_000_000))
        self.assertEqual(SimTime.from_ns(42).ns, 42)
        self.assertEqual(SimTime.from_ms(1.5).ns, 1_500_000)
        self.assertEqual(SimTime.from_s(2).ns, 2_000_000_000)
        self.assertEqual(ms(-10).ns, -10_000_000)
        self.assertEqual(ms(500).ms, 500.0)
        self.assertEqual(ms(500).s, 0.5)
        self.assertEqual(ns(1_500_000).ms, 1.5)
        self.assertEqual(s(2).s, 2.0)

    def test_factory_rejects_invalid_values(self) -> None:
        for bad in (True, False, "10", None, [10]):
            with self.assertRaises(TypeError):
                SimTime(bad)  # type: ignore[arg-type]
            with self.assertRaises(TypeError):
                ns(bad)  # type: ignore[arg-type]
            with self.assertRaises(TypeError):
                ms(bad)  # type: ignore[arg-type]
            with self.assertRaises(TypeError):
                s(bad)  # type: ignore[arg-type]
        with self.assertRaises(TypeError):
            ns(1.5)  # type: ignore[arg-type]
        with self.assertRaises(TypeError):
            SimTime(1.5)  # type: ignore[arg-type]
        for non_finite in (float("nan"), float("inf"), float("-inf"), 1e308, -1e308):
            with self.assertRaises(ValueError):
                ms(non_finite)
            with self.assertRaises(ValueError):
                s(non_finite)

    def test_arithmetic_and_comparisons(self) -> None:
        a = ms(100)
        b = ms(25)
        self.assertEqual(a + b, ms(125))
        self.assertEqual(a - b, ms(75))
        self.assertEqual(b - a, ms(-75))
        self.assertEqual(+a, ms(100))
        self.assertEqual(-a, ms(-100))
        self.assertEqual(abs(-a), ms(100))

        # Scalar multiply and divide
        self.assertEqual(b * 4, ms(100))
        self.assertEqual(4 * b, ms(100))
        self.assertEqual(b * 0.5, ms(12.5))
        self.assertEqual(0.5 * b, ms(12.5))
        self.assertEqual(a / 4, ms(25))
        self.assertEqual(a / 2.5, ms(40))
        self.assertEqual(a // 3, ns(33_333_333))
        # Exact arbitrary-precision int division (no float rounding loss above 2**53 or OverflowError).
        big = ns((1 << 60) + 2)
        self.assertEqual(big / 2, ns((1 << 59) + 1))
        self.assertEqual(ns(10**400) / 10**399, ns(10))

        # Ratio, floor division, modulo, divmod between SimTime
        self.assertEqual(a / b, 4.0)
        self.assertEqual(ms(21) // ms(10), 2)
        self.assertEqual(-(-ms(21) // ms(10)) * ms(10), ms(30))
        self.assertEqual(ms(21) % ms(10), ms(1))
        self.assertEqual(divmod(ms(21), ms(10)), (2, ms(1)))

        # Division by zero and non-finite scalar
        with self.assertRaises(ZeroDivisionError):
            _ = a / ms(0)
        with self.assertRaises(ZeroDivisionError):
            _ = a / 0
        with self.assertRaises(ZeroDivisionError):
            _ = a / 0.0
        with self.assertRaises(ZeroDivisionError):
            _ = a // ms(0)
        with self.assertRaises(ZeroDivisionError):
            _ = a // 0
        with self.assertRaises(ZeroDivisionError):
            _ = a % ms(0)
        with self.assertRaises(ZeroDivisionError):
            _ = divmod(a, ms(0))
        for bad_f in (math.nan, math.inf, -math.inf):
            with self.assertRaises(ValueError):
                _ = a * bad_f
            with self.assertRaises(ValueError):
                _ = bad_f * a
            with self.assertRaises(ValueError):
                _ = a / bad_f

    def test_bare_numbers_rejected_in_add_sub_compare_and_bool_mul(self) -> None:
        t = ms(100)
        # Equality with bare int/float is False, never True.
        self.assertNotEqual(ms(0), 0)
        self.assertFalse(ms(0) == 0)
        self.assertFalse(ms(100) == 100_000_000)

        for expr in (
            lambda: t + 10,
            lambda: 10 + t,
            lambda: t + 1.5,
            lambda: t - 10,
            lambda: 10 - t,
            lambda: t < 100,
            lambda: t <= 100,
            lambda: t > 0,
            lambda: t >= 0,
            lambda: t < 1.0,
            lambda: t * True,
            lambda: True * t,
            lambda: t / True,
            lambda: t // True,
            lambda: 10 / t,
            lambda: 10 // t,
            lambda: t % 10,
            lambda: divmod(t, 10),
        ):
            with self.assertRaises(TypeError):
                expr()

    def test_ordering_hash_bool_and_formatting(self) -> None:
        self.assertLess(ms(-1), ms(0))
        self.assertLess(ms(0), ns(1))
        self.assertLessEqual(ms(10), ms(10))
        self.assertGreater(s(1), ms(999))
        self.assertGreaterEqual(ms(500), s(0.5))

        self.assertFalse(bool(ms(0)))
        self.assertTrue(bool(ns(1)))
        self.assertTrue(bool(ms(-1)))

        self.assertEqual(hash(ms(500)), hash(s(0.5)))
        self.assertEqual({ms(500): "half"}[s(0.5)], "half")

        self.assertEqual(str(ms(0)), "0 ms")
        self.assertEqual(str(ms(500)), "500 ms")
        self.assertEqual(str(ms(-5)), "-5 ms")
        self.assertEqual(str(ms(1.5)), "1.5 ms")
        self.assertEqual(str(ns(10_000_001)), "10.000001 ms")
        self.assertEqual(str(ns(42)), "42 ns")
        self.assertEqual(str(ns(-7)), "-7 ns")
        self.assertEqual(repr(ms(500)), "SimTime(500 ms)")
        self.assertEqual(repr(ns(42)), "SimTime(42 ns)")

    def test_require_sim_time(self) -> None:
        self.assertEqual(require_sim_time(ms(10), name="duration"), ms(10))
        self.assertIsNone(require_sim_time(None, name="at", allow_none=True))
        with self.assertRaises(TypeError) as ctx:
            require_sim_time(500, name="duration")
        self.assertIn("ms(500)", str(ctx.exception))
        with self.assertRaises(TypeError):
            require_sim_time(None, name="duration", allow_none=False)
        with self.assertRaises(ValueError):
            require_sim_time(SimTime(1 << 63), name="at")


def _write_fake_launcher(tmp_dir: pathlib.Path, body: str) -> pathlib.Path:
    script = tmp_dir / "fake_launcher.py"
    script.write_text(f"#!{sys.executable}\n{body}\n", encoding="utf-8")
    if os.name != "nt":
        script.chmod(script.stat().st_mode | stat.S_IEXEC)
    return script


class CheckConfigUnitTest(unittest.TestCase):
    def _run_with_fake(self, body: str, **kwargs):
        with tempfile.TemporaryDirectory() as td:
            tmp = pathlib.Path(td)
            launcher = _write_fake_launcher(tmp, body)
            if os.name == "nt":
                self.skipTest("executable script shebang test is POSIX-only")
            return check_config(launcher, tmp / "sim.yaml", **kwargs)

    def test_check_config_forwards_cli_flags_and_filters_variables(self) -> None:
        payload = {
            "vehicle_sil_check": 2,
            "vehicle_sil": "0.8.0",
            "file": "sim.yaml",
            "result": "passed",
            "strict": True,
            "errors": 0,
            "warnings": 0,
            "notes": 0,
            "participants": [
                {
                    "name": "Engine",
                    "status": "described",
                    "variables": [
                        {"name": "ecu.connected", "type": "bool", "causality": "input", "builtin": True},
                        {"name": "engine.throttle", "type": "real", "causality": "input", "builtin": False, "unit": "%"},
                        {"name": "engine.speed", "type": "integer", "causality": "output", "builtin": False, "unit": "rpm"},
                        {"name": "engine.gain", "type": "real", "causality": "parameter", "builtin": False},
                        {"name": "engine.unknown", "type": "real", "causality": "unspecified", "builtin": False},
                    ],
                },
                {
                    "name": "Dashboard",
                    "status": "described",
                    "variables": [
                        {"name": "ecu.connected", "type": "bool", "causality": "input", "builtin": True},
                        {"name": "dashboard.speed", "type": "integer", "causality": "output", "builtin": False},
                    ],
                },
                {
                    "name": "DisabledEcu",
                    "status": "disabled",
                    "variables": None,
                },
            ],
            "networks": [{"name": "J1939_CAN", "kind": "can", "participants": ["Engine", "Dashboard"]}],
            "scenario": {"file": "smoke.yaml", "case": "fast"},
            "findings": [],
        }
        body = (
            "import json, sys\n"
            f"payload = {json.dumps(payload)!r}\n"
            "data = json.loads(payload)\n"
            "data['argv'] = sys.argv[1:]\n"
            "print(json.dumps(data))\n"
        )
        res = self._run_with_fake(
            body,
            variant="hil",
            scenario="smoke.yaml",
            case="fast",
            params={"throttle": 50, "flag": True, "ratio": 1.5, "tag": "a"},
            disable=["DisabledEcu"],
            enable=["Engine"],
            manual=["Dashboard"],
            strict=True,
            file_only=False,
        )
        self.assertIsInstance(res, CheckResult)
        self.assertTrue(res.ok)
        self.assertEqual(res.result, "passed")
        self.assertEqual(res.findings, [])
        self.assertEqual(len(res.participants), 3)
        self.assertEqual(len(res.networks), 1)
        self.assertEqual(res.scenario, {"file": "smoke.yaml", "case": "fast"})

        argv = res.raw["argv"]
        self.assertEqual(argv[:2], ["check", "--json"])
        self.assertIn("--variant", argv)
        self.assertIn("hil", argv)
        self.assertIn("--scenario", argv)
        self.assertIn("--case", argv)
        self.assertIn("throttle=50", argv)
        self.assertIn("flag=true", argv)
        self.assertIn("ratio=1.5", argv)
        self.assertIn("tag=a", argv)
        self.assertIn("--disable", argv)
        self.assertIn("--enable", argv)
        self.assertIn("--manual", argv)
        self.assertIn("--strict=true", argv)
        self.assertNotIn("--file-only", argv)

        # Default variables(): excludes builtins, includes all participants; unknown causality is fail-closed writable=False.
        all_app = res.variables()
        self.assertEqual(
            [(v["participant"], v["name"], v["writable"]) for v in all_app],
            [
                ("Engine", "engine.throttle", True),
                ("Engine", "engine.speed", False),
                ("Engine", "engine.gain", True),
                ("Engine", "engine.unknown", False),
                ("Dashboard", "dashboard.speed", False),
            ],
        )
        # Filter by participant + writable.
        writable_eng = res.variables(participant="Engine", writable=True)
        self.assertEqual([v["name"] for v in writable_eng], ["engine.throttle", "engine.gain"])
        readonly_eng = res.variables("Engine", writable=False)
        self.assertEqual([v["name"] for v in readonly_eng], ["engine.speed", "engine.unknown"])
        with_builtin = res.variables("Engine", include_builtin=True)
        self.assertEqual(
            [v["name"] for v in with_builtin],
            ["ecu.connected", "engine.throttle", "engine.speed", "engine.gain", "engine.unknown"],
        )

    def test_check_config_returns_non_ok_on_failed_exit_codes(self) -> None:
        for exit_code, status in ((1, "failed"), (3, "unreadable"), (4, "usage")):
            body = (
                "import json, sys\n"
                f"print(json.dumps({{'vehicle_sil_check': 2, 'result': {status!r}, "
                "'findings': [{'severity': 'error', 'code': 'value', 'message': 'bad'}], "
                "'participants': [], 'networks': []}))\n"
                f"sys.exit({exit_code})\n"
            )
            res = self._run_with_fake(body, file_only=True, strict=False)
            self.assertFalse(res.ok)
            self.assertEqual(res.result, status)
            self.assertEqual(len(res.findings), 1)

    def test_check_config_raises_launch_error_on_bad_output_or_missing_binary(self) -> None:
        with self.assertRaises(LaunchError):
            check_config("/nonexistent/vehicle_sil_launch_missing", "sim.yaml")
        with self.assertRaises(LaunchError):
            self._run_with_fake("import sys; sys.stderr.write('boom\\n'); sys.exit(2)")
        with self.assertRaises(LaunchError):
            self._run_with_fake("print('not json')")
        with self.assertRaises(LaunchError):
            self._run_with_fake("import json; print(json.dumps({'vehicle_sil_check': 99, 'result': 'passed'}))")
        with self.assertRaises(LaunchError):
            self._run_with_fake("print('{\"vehicle_sil_check\": 2, \"result\": \"passed\", \"bad\": NaN}')")

    def test_check_config_argument_validation(self) -> None:
        with self.assertRaises(TypeError):
            check_config("launch", "sim.yaml", manual=True)  # type: ignore[arg-type]
        with self.assertRaises(TypeError):
            check_config("launch", "sim.yaml", manual=False)  # type: ignore[arg-type]
        with self.assertRaises(TypeError):
            check_config("launch", "sim.yaml", strict="yes")  # type: ignore[arg-type]
        with self.assertRaises(TypeError):
            check_config("launch", "sim.yaml", file_only=1)  # type: ignore[arg-type]
        with self.assertRaises(ValueError):
            check_config("launch", "sim.yaml", timeout=0)
        with self.assertRaises(ValueError):
            check_config("launch", "sim.yaml", params={"a=b": 1})
        with self.assertRaises(ValueError):
            check_config("launch", "sim.yaml", params={"x": float("nan")})

    def test_stdlib_only_under_python_dash_s(self) -> None:
        env = dict(os.environ, PYTHONPATH=str(_PYTHON_DIR))
        code = (
            "import sys; "
            "from vehicle_sil_control import SimTime, ms, ns, s, check_config, CheckResult; "
            "t = ms(250) + s(0.25) + ns(0); "
            "assert t == ms(500) and t.ms == 500.0 and t.s == 0.5; "
            "assert 'grpc' not in sys.modules and 'vehicle_sil_control.client' not in sys.modules"
        )
        proc = subprocess.run([sys.executable, "-S", "-c", code], env=env, capture_output=True, text=True)
        self.assertEqual(proc.returncode, 0, proc.stderr)


if __name__ == "__main__":
    unittest.main()
