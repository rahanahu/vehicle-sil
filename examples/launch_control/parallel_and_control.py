# SPDX-License-Identifier: MIT
"""Combine B4 fixed-time `parallel` scenarios (static + dynamic file/inline + post-failure exclusion
release) with A5/A6 `Control` operations (`until=ms(0)`, `run_until`, `sample`, `step_until`).

    python examples/launch_control/parallel_and_control.py \\
        --launch build/<preset>/tools/launch/vehicle_sil_launch \\
        build/<preset>/examples/ecu_main/simulation.yaml

Needs a vehicle_sil_launch with --control (included in prebuilt vehicle-sil-tools-* archives,
or built from source with -DVEHICLE_SIL_BUILD_CONTROL_SERVER=ON) and vehicle_sil_control with
its gRPC stubs on PYTHONPATH (docs/control-api.md, "Python").
Prints each verified check; exit code 0 if all checks pass, 1 otherwise.
"""
from __future__ import annotations

import argparse
import pathlib
import sys
import tempfile
from typing import Any, Sequence

_HERE = pathlib.Path(__file__).resolve().parent
if str(_HERE) not in sys.path:
    sys.path.insert(0, str(_HERE))

from _observation_checks import (  # noqa: E402
    confirm_run_reusable,
    verify_sample_evidence,
    verify_timeline_observations,
)
from vehicle_sil_control import (  # noqa: E402
    ControlError,
    Launch,
    LaunchError,
    Serve,
    ServeError,
    ms,
    s,
)

STATIC_PARALLEL_YAML = """\
vehicle_sil_scenario: 2
name: static_parallel_throttle_check
steps:
  - name: parallel throttle ramp and delayed return
    parallel:
      branches:
        - steps:
            - ramp:
                Engine.engine.throttle: { from: 20, to: 60, over_ms: 400 }
        - steps:
            - after_ms: 500
              set: { Engine.engine.throttle: 20 }
  - after_ms: 100
    expect:
      Engine.engine.speed: { ge: 1200 }
      Dashboard.dashboard.engine_speed: { ge: 1200 }
"""

DYNAMIC_FILE_PARALLEL_YAML = """\
vehicle_sil_scenario: 2
name: dynamic_file_parallel_check
steps:
  - name: parallel ramp and delayed throttle settle
    parallel:
      branches:
        - steps:
            - ramp:
                Engine.engine.throttle: { from: 20, to: 50, over_ms: 200 }
        - steps:
            - after_ms: 250
              set: { Engine.engine.throttle: 30 }
  - after_ms: 50
    expect:
      Engine.engine.throttle: { near: 30, tolerance: 1 }
      Engine.engine.speed: { ge: 0 }
"""

DYNAMIC_INLINE_PARALLEL_YAML = """\
vehicle_sil_scenario: 2
name: dynamic_inline_parallel_check
steps:
  - name: inline parallel throttle ramp and delayed settle
    parallel:
      branches:
        - steps:
            - ramp:
                Engine.engine.throttle: { from: 30, to: 50, over_ms: 200 }
        - steps:
            - after_ms: 250
              set: { Engine.engine.throttle: 30 }
  - after_ms: 50
    expect:
      Engine.engine.throttle: { near: 30, tolerance: 1 }
      Engine.engine.speed: { ge: 800 }
"""

DYNAMIC_FAILING_YAML = """\
vehicle_sil_scenario: 2
name: dynamic_intentional_fail
steps:
  - at_ms: 0
    expect: { Engine.engine.speed: { ge: 99999 } }
"""

DYNAMIC_FOLLOWUP_YAML = """\
vehicle_sil_scenario: 2
name: dynamic_followup_pass
steps:
  - at_ms: 0
    set: { Engine.engine.throttle: 40 }
  - after_ms: 50
    expect: { Engine.engine.throttle: { near: 40, tolerance: 1 } }
"""


def _verify_scenario_event(
    event: dict[str, Any],
    *,
    expected_run_id: str,
    expected_scenario_id: int,
    expected_status: str,
) -> tuple[bool, str]:
    actual_run = event.get("run")
    actual_sid = event.get("scenario_id")
    scenario_info = event.get("scenario") if isinstance(event.get("scenario"), dict) else {}
    actual_status = scenario_info.get("status")
    ok = (
        actual_run == expected_run_id
        and actual_sid == expected_scenario_id
        and actual_status == expected_status
    )
    detail = (
        f"run={actual_run} (expected {expected_run_id}), "
        f"scenario_id={actual_sid} (expected {expected_scenario_id}), "
        f"status={actual_status!r} (expected {expected_status!r})"
    )
    return ok, detail


def _parse_args(argv: Sequence[str] | None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--launch", required=True, help="path to the vehicle_sil_launch executable")
    parser.add_argument("config", help="examples/ecu_main/simulation.yaml in the build tree")
    parser.add_argument(
        "--out",
        default=None,
        help="optional fresh output directory for recorded timelines (default: temporary directory)",
    )
    return parser.parse_args(argv)


def _run_all(launch_path: str, config_path: str, work_dir: pathlib.Path) -> int:
    problems: list[str] = []

    def expect(ok: bool, what: str) -> None:
        print(("ok   " if ok else "FAIL ") + what)
        if not ok:
            problems.append(what)

    static_scn = work_dir / "static_parallel.yaml"
    static_scn.write_text(STATIC_PARALLEL_YAML, encoding="utf-8")
    dynamic_scn = work_dir / "dynamic_parallel.yaml"
    dynamic_scn.write_text(DYNAMIC_FILE_PARALLEL_YAML, encoding="utf-8")

    # Part 1: Resident Serve running (a) static B4 parallel scenario and
    # (b) dynamic file + inline B4 parallel scenarios + post-failure exclusion release.
    with Serve(launch_path, config_path, control=True) as runner:
        static_tl_path = work_dir / "static.timeline.json"
        with runner.start(
            scenario=static_scn,
            timeline=static_tl_path,
            record=["Engine.engine.throttle", "Engine.engine.speed", "Dashboard.dashboard.engine_speed"],
        ) as run1:
            res1 = run1.wait()
            reusable1, cleanup1 = confirm_run_reusable(run1, res1)
            expect(
                res1.get("result") == "passed" and res1.get("ok") is True and reusable1,
                f"static B4 parallel passed and launcher ready ({res1.get('result')}, issues={cleanup1})",
            )
            with run1.timeline() as tl1:
                obs1 = verify_timeline_observations(
                    tl1,
                    ["Engine.engine.throttle", "Engine.engine.speed", "Dashboard.dashboard.engine_speed"],
                    check_at_ms=600.0,
                    expectations=[
                        {"variable": "Engine.engine.throttle", "op": "~=", "expected": 20.0, "tolerance": 0.5},
                        {"variable": "Dashboard.dashboard.engine_speed", "op": ">=", "expected": 1200},
                    ],
                )
                expect(obs1["ok"], f"static B4 timeline observations verified ({obs1['status']})")

        dynamic_tl_path = work_dir / "dynamic.timeline.json"
        with runner.start(
            allow_scenarios=True,
            start_paused=True,
            speed="max",
            timeline=dynamic_tl_path,
            record=["Engine.engine.throttle", "Engine.engine.speed", "Dashboard.dashboard.engine_speed"],
        ) as run2:
            expect(run2.id != run1.id, f"dynamic run got distinct run ID ({run2.id})")
            with run2.control() as c:
                c.sim.resume()
                run2.wait_for_event("phase", phase="running")

                # Dynamic file scenario correlated explicitly by scenario_id.
                start_file = run2.run_scenario(scenario=dynamic_scn)
                ev_file = run2.wait_scenario(start_file["scenario_id"])
                ok_file, detail_file = _verify_scenario_event(
                    ev_file,
                    expected_run_id=run2.id,
                    expected_scenario_id=start_file["scenario_id"],
                    expected_status="passed",
                )
                file_origin_ms = ev_file.get("scenario", {}).get("start_ms")
                expect(
                    ok_file and file_origin_ms is not None,
                    f"dynamic file B4 scenario ({detail_file}, start_ms={file_origin_ms})",
                )

                # Dynamic inline B4 parallel scenario correlated explicitly by scenario_id.
                start_inline = run2.run_scenario(yaml=DYNAMIC_INLINE_PARALLEL_YAML)
                ev_inline = run2.wait_scenario(start_inline["scenario_id"])
                ok_inline, detail_inline = _verify_scenario_event(
                    ev_inline,
                    expected_run_id=run2.id,
                    expected_scenario_id=start_inline["scenario_id"],
                    expected_status="passed",
                )
                expect(ok_inline, f"dynamic inline B4 scenario ({detail_inline})")

                # Dynamic failing scenario: confirm exclusion release before manual A5 write
                # and follow-up scenario. Note that previously issued writes may still settle late,
                # and the overall Run stays FAIL even when a subsequent scenario passes.
                start_fail = run2.run_scenario(yaml=DYNAMIC_FAILING_YAML)
                ev_fail = run2.wait_scenario(start_fail["scenario_id"])
                ok_fail, detail_fail = _verify_scenario_event(
                    ev_fail,
                    expected_run_id=run2.id,
                    expected_scenario_id=start_fail["scenario_id"],
                    expected_status="failed",
                )
                expect(ok_fail, f"dynamic failing scenario reported failure ({detail_fail})")

                released = run2.wait_for_event("state", after=ev_fail, scenario=False)
                write_allowed = bool(
                    isinstance(released.get("allowed"), dict)
                    and isinstance(released["allowed"].get("write"), dict)
                    and released["allowed"]["write"].get("ok") is True
                )
                expect(write_allowed, "exclusive scenario control released after failure")

                # Manual A5 write while free-running after exclusion release.
                c.write(updates={"Engine": {"engine.throttle": 35.0}})

                # Follow-up passing dynamic scenario in the same Run.
                start_follow = run2.run_scenario(yaml=DYNAMIC_FOLLOWUP_YAML)
                ev_follow = run2.wait_scenario(start_follow["scenario_id"])
                ok_follow, detail_follow = _verify_scenario_event(
                    ev_follow,
                    expected_run_id=run2.id,
                    expected_scenario_id=start_follow["scenario_id"],
                    expected_status="passed",
                )
                follow_info = ev_follow.get("scenario") if isinstance(ev_follow.get("scenario"), dict) else {}
                follow_over_ms = follow_info.get("over_at_ms")
                expect(
                    ok_follow and follow_over_ms is not None,
                    f"follow-up dynamic scenario passed ({detail_follow}, over_at_ms={follow_over_ms})",
                )

            final2 = run2.stop()
            reusable2, cleanup2 = confirm_run_reusable(run2, final2)
            expect(
                final2.get("result") == "failed" and final2.get("ok") is False and reusable2,
                f"run remained FAIL after follow-up pass and confirmed cleanup "
                f"(result={final2.get('result')}, ok={final2.get('ok')}, issues={cleanup2})",
            )
            with run2.timeline() as tl2:
                # Stopping a free-running multi-rate run (Dashboard at 5 ms, Engine at 10 ms) can
                # leave recorded_to_ms on an odd 5 ms tick 5 ms ahead of Engine's last sample.
                # Verify at an explicit Engine 10 ms tick strictly before follow_over_ms.
                dynamic_check_ms: float | None = None
                if isinstance(follow_over_ms, (int, float)) and not isinstance(follow_over_ms, bool):
                    dynamic_check_ms = max(0.0, float((int(follow_over_ms) - 10) // 10 * 10))
                obs2 = verify_timeline_observations(
                    tl2,
                    ["Engine.engine.throttle", "Engine.engine.speed"],
                    check_at_ms=dynamic_check_ms,
                    expectations=[
                        {"variable": "Engine.engine.throttle", "op": "~=", "expected": 40.0, "tolerance": 1.0},
                    ],
                )
                expect(
                    obs2["ok"],
                    f"dynamic run timeline verified at {dynamic_check_ms} ms ({obs2['status']}, "
                    f"missing={obs2['missing_issues']}, failures={obs2['value_failures']})",
                )

    expect(runner.returncode == 0, f"resident launcher exited cleanly ({runner.returncode})")

    # Part 2: A5/A6 Control with Launch (Step-0 write without assuming initial hold is sampled,
    # run_until, exact A6 Sample verification, and sole-time-advancer step_until with bool predicate).
    with Launch(
        launch_path,
        config_path,
        start_paused=True,
        samples="every_step",
        stop_at_ms=3000,
    ) as launch:
        with launch.control() as c:
            # Step-0 write applied on the first cycle; initial hold before step 0 has no sample yet.
            op0 = c.write(updates={"Engine": {"engine.throttle": 50.0}}, until=ms(0))
            expect(
                op0.target("Engine").applied_at == ms(0),
                f"Step-0 write applied at {op0.target('Engine').applied_at}",
            )

            c.sim.run_until(ms(30))
            sample = c.sample("Engine", at=ms(30))
            observation = {
                "run": sample.run,
                "peer": sample.peer,
                "sequence": sample.sequence,
                "incarnation": sample.incarnation,
                "connection_id": sample.connection_id,
                "time_ns": sample.time.ns,
                "values": dict(sample.values),
            }
            proof_check = verify_sample_evidence(
                observation,
                expected_run=c.run,
                expected_peer="Engine",
                expected_time_ns=ms(30).ns,
                expected_values={"engine.throttle": 50.0},
            )
            expect(
                proof_check["ok"],
                f"A6 exact sample verified at 30 ms (run={sample.run}, seq={sample.sequence}, "
                f"issues={proof_check['issues']})",
            )

            # step_until: sole virtual-time advancer with a built-in bool predicate.
            step_res = c.step_until(
                lambda snap: bool(snap.values["Engine"].values["engine.speed"] >= 1000),
                peers=["Engine"],
                step=ms(10),
                max_duration=s(2),
                collect=True,
            )
            matched_speed = (
                step_res.snapshot.values["Engine"].values["engine.speed"]
                if step_res.snapshot is not None
                else None
            )
            expect(
                step_res.matched is True and matched_speed is not None and matched_speed >= 1000,
                f"step_until matched at {step_res.time} (speed={matched_speed} rpm, steps={step_res.steps})",
            )

            # For externally driven / real-time tests (where this script must NOT advance time),
            # observe strictly newer samples with wait_until instead of step_until:
            #
            #   before = c.wait_until("Engine", lambda v: bool(v["engine.speed"] >= 0))
            #   after = c.wait_until("Engine", lambda v: bool(v["engine.speed"] >= 1100), after=before)

        stop_result = launch.stop()
        expect(
            stop_result.get("result") == "stopped" and stop_result.get("ok") is True,
            f"Launch stopped cleanly ({stop_result.get('result')}, ok={stop_result.get('ok')})",
        )

    expect(launch.returncode == 0, f"one-shot launcher exited cleanly ({launch.returncode})")

    print("all as expected" if not problems else f"{len(problems)} not as expected")
    return 0 if not problems else 1


def main(argv: Sequence[str] | None = None) -> int:
    args = _parse_args(argv)
    if args.out is not None:
        try:
            out_dir = pathlib.Path(args.out).resolve()
            out_dir.mkdir(parents=True, exist_ok=False)
        except (OSError, ValueError) as exc:
            print(f"FAIL could not create fresh output directory {args.out}: {exc}")
            return 1
        return _run_all(args.launch, args.config, out_dir)
    with tempfile.TemporaryDirectory(prefix="vsil_parallel_control_") as tmp:
        return _run_all(args.launch, args.config, pathlib.Path(tmp))


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except (ServeError, LaunchError, ControlError) as exc:
        print(f"FAIL {exc}")
        raise SystemExit(1)
