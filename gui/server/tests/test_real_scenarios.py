"""Scenario saving (POST api/scenario) against the real vehicle_sil_launch standalone check.

Only the launcher is needed (no example ECU). Runs when VEHICLE_SIL_GUI_LAUNCHER names a real
vehicle_sil_launch (scripts/verify-gui.py --launcher <path>); otherwise skipped, with the reason.
"""

from __future__ import annotations

import asyncio
import os
from pathlib import Path

import aiohttp
import pytest
from conftest import BoundTestServer

from vehicle_sil_gui.launcher import Launcher
from vehicle_sil_gui.server import GuiServer, Options

LAUNCHER = os.environ.get("VEHICLE_SIL_GUI_LAUNCHER")
REASON = ("no real launcher: set VEHICLE_SIL_GUI_LAUNCHER to build/<preset>/tools/launch/vehicle_sil_launch "
          "(scripts/verify-gui.py --launcher <path>)" if not LAUNCHER or not Path(LAUNCHER).is_file() else None)
pytestmark = pytest.mark.skipif(REASON is not None, reason=REASON or "")


def test_real_save_scenario_cpp_validation(tmp_path: Path) -> None:
    """Real C++ vehicle_sil_launch standalone scenario check catches timing/param/template/expect_can errors
    and does NOT inject participant timeout flags (even when non-default timeouts are configured)."""
    assert LAUNCHER is not None
    real_launch = Path(LAUNCHER)

    root = tmp_path / "workspace"
    root.mkdir()
    (root / "simulation.yaml").write_text(
        "vehicle_sil_simulation: 3\nparticipants:\n  - name: Engine\n    command: [echo, ok]\n",
        encoding="utf-8",
    )

    valid_yaml = (
        "vehicle_sil_scenario: 2\n"
        "name: saved throttle test\n"
        "params:\n"
        "  target: 40.0\n"
        "steps:\n"
        "  - at_ms: 0\n"
        "    set:\n"
        '      Engine.throttle: "${target}"\n'
        "  - after_ms: 20\n"
        "    expect:\n"
        "      Engine.rpm: { ge: 1000 }\n"
    )

    async def run() -> None:
        srv = GuiServer(
            Options(
                root=root,
                launcher=Launcher(real_launch),
                port=0,
                token="tok",
                participant_start_timeout_ms=15000,
                participant_stop_timeout_ms=5000,
            )
        )
        ts = BoundTestServer(srv)
        async with ts:
            port = ts.port
            headers = {
                "Authorization": "Bearer tok",
                "Origin": f"http://127.0.0.1:{port}",
                "Host": f"127.0.0.1:{port}",
            }
            async with aiohttp.ClientSession() as http:
                # Decreasing at_ms -> C++ scenario-time error -> 422 invalid-scenario, zero partial file!
                bad_time_yaml = (
                    "vehicle_sil_scenario: 2\n"
                    "steps:\n"
                    "  - at_ms: 50\n"
                    "    set: { Engine.throttle: 10 }\n"
                    "  - at_ms: 10\n"
                    "    set: { Engine.throttle: 20 }\n"
                )
                async with http.post(
                    ts.make_url("/api/scenario"),
                    json={"file": "scenarios/cpp_bad_time.yaml", "text": bad_time_yaml},
                    headers=headers,
                ) as r_bad:
                    body_bad = await r_bad.json()
                    assert r_bad.status == 422 and body_bad["error"]["code"] == "invalid-scenario", body_bad
                    assert body_bad["error"]["detail"]["findings"], body_bad
                    assert not (root / "scenarios" / "cpp_bad_time.yaml").exists()

                # Undeclared "${missing_param}" -> C++ scenario-param error -> 422 invalid-scenario!
                bad_param_yaml = (
                    "vehicle_sil_scenario: 2\n"
                    "steps:\n"
                    "  - at_ms: 0\n"
                    '    set: { Engine.throttle: "${missing_param}" }\n'
                )
                async with http.post(
                    ts.make_url("/api/scenario"),
                    json={"file": "scenarios/cpp_bad_param.yaml", "text": bad_param_yaml},
                    headers=headers,
                ) as r_par:
                    body_par = await r_par.json()
                    assert r_par.status == 422 and body_par["error"]["code"] == "invalid-scenario", body_par
                    assert not (root / "scenarios" / "cpp_bad_param.yaml").exists()

                # Uncreated nested directory save works with --text-from-stdin and creates dirs only on pass!
                async with http.post(
                    ts.make_url("/api/scenario"),
                    json={"file": "scenarios/deep_new/cpp_valid.yaml", "text": valid_yaml},
                    headers=headers,
                ) as r_ok:
                    body_ok = await r_ok.json()
                    assert r_ok.status == 200, body_ok
                    assert (root / "scenarios" / "deep_new" / "cpp_valid.yaml").is_file()

                # Multi-case scenarios whose cases target disjoint `only:` variants succeed (200),
                # while contradictory top-level `only:` vs case `only:` is rejected (422)!
                disjoint_cases_yaml = (
                    "vehicle_sil_scenario: 2\n"
                    "name: Multi-case with disjoint variant only\n"
                    "params:\n"
                    "  p: 1\n"
                    "cases:\n"
                    "  case_any:\n"
                    "    params: { p: 5 }\n"
                    "  case_a:\n"
                    "    only: [var_a]\n"
                    "    params: { p: 10 }\n"
                    "  case_b:\n"
                    "    only: [var_b]\n"
                    "    params: { p: 20 }\n"
                    "steps:\n"
                    "  - at_ms: 0\n"
                    '    set: { Engine.throttle: "${p}" }\n'
                )
                async with http.post(
                    ts.make_url("/api/scenario"),
                    json={"file": "scenarios/disjoint_cases.yaml", "text": disjoint_cases_yaml},
                    headers=headers,
                ) as r_disjoint:
                    body_disjoint = await r_disjoint.json()
                    assert r_disjoint.status == 200, body_disjoint
                    assert (root / "scenarios" / "disjoint_cases.yaml").is_file()

                contradictory_only_yaml = (
                    "vehicle_sil_scenario: 2\n"
                    "only: [var_a]\n"
                    "cases:\n"
                    "  case_b:\n"
                    "    only: [var_b]\n"
                    "steps:\n"
                    "  - at_ms: 0\n"
                    "    set: { Engine.throttle: 1 }\n"
                )
                async with http.post(
                    ts.make_url("/api/scenario"),
                    json={"file": "scenarios/contradictory_only.yaml", "text": contradictory_only_yaml},
                    headers=headers,
                ) as r_contra:
                    body_contra = await r_contra.json()
                    assert r_contra.status == 422 and body_contra["error"]["code"] == "invalid-scenario", body_contra
                    assert not (root / "scenarios" / "contradictory_only.yaml").exists()

                # Valid `faults:` scenarios succeed without vehicle_sil_can_bus_simulator.
                lin_fault_yaml = (
                    "vehicle_sil_scenario: 2\n"
                    "faults:\n"
                    "  - network: LIN1\n"
                    "    participant: EcuA\n"
                    "    direction: tx\n"
                    "    from_ms: 10\n"
                    "    until_ms: 50\n"
                    "steps:\n"
                    "  - at_ms: 0\n"
                    "    set: { EcuA.x: 1 }\n"
                )
                async with http.post(
                    ts.make_url("/api/scenario"),
                    json={"file": "scenarios/lin_fault.yaml", "text": lin_fault_yaml},
                    headers=headers,
                ) as r_fault:
                    body_fault = await r_fault.json()
                    assert r_fault.status == 200, body_fault
                    assert (root / "scenarios" / "lin_fault.yaml").is_file()

                # Unbound expect_can with valid signal expectations passes (200), while bad state/operator fails (422).
                ok_can_yaml = (
                    "vehicle_sil_scenario: 2\n"
                    "steps:\n"
                    "  - expect_can:\n"
                    "      network: CAN1\n"
                    "      match: any\n"
                    "      j1939: { message: EEC1 }\n"
                    "      expect:\n"
                    "        EngineSpeed: { near: 1200, tolerance: 25 }\n"
                    "        Status: { state: valid }\n"
                    "    within_ms: 200\n"
                )
                async with http.post(
                    ts.make_url("/api/scenario"),
                    json={"file": "scenarios/can_ok.yaml", "text": ok_can_yaml},
                    headers=headers,
                ) as r_can_ok:
                    body_can_ok = await r_can_ok.json()
                    assert r_can_ok.status == 200, body_can_ok

                bad_can_yaml = (
                    "vehicle_sil_scenario: 2\n"
                    "steps:\n"
                    "  - expect_can:\n"
                    "      network: CAN1\n"
                    "      match: any\n"
                    "      j1939: { message: EEC1 }\n"
                    "      expect:\n"
                    "        Status: { state: bogus_state }\n"
                    "    within_ms: 200\n"
                )
                async with http.post(
                    ts.make_url("/api/scenario"),
                    json={"file": "scenarios/can_bad.yaml", "text": bad_can_yaml},
                    headers=headers,
                ) as r_can_bad:
                    body_can_bad = await r_can_bad.json()
                    assert r_can_bad.status == 422 and body_can_bad["error"]["code"] == "invalid-scenario", body_can_bad
                    assert not (root / "scenarios" / "can_bad.yaml").exists()
            await srv.shutdown()

    asyncio.run(run())
