# SPDX-License-Identifier: MIT
"""Runs the two ECUs of examples/ecu_main with vehicle_sil_launch and its control server, pauses the
running simulation, writes a variable at a set time, steps on, reads the time and the values together
and checks them, then lets the simulation run to its end as fast as possible.

    python examples/launch_control/pause_and_step.py \
        --launch build/<preset>/tools/launch/vehicle_sil_launch \
        build/<preset>/examples/ecu_main/simulation.yaml

Needs a vehicle_sil_launch with --control (included in prebuilt vehicle-sil-tools-* archives,
or built from source with -DVEHICLE_SIL_BUILD_CONTROL_SERVER=ON) and vehicle_sil_control with
its gRPC stubs on PYTHONPATH (docs/control-api.md, "Python").
Prints what it did; exit code 0 if everything was as expected, 1 if not.

The engine's speed moves 50 rpm per 10 ms step towards 800 rpm + 20 rpm per percent of throttle,
from 0 rpm; its throttle starts at 20 % (1200 rpm). The simulation runs at a quarter of real time
(1000 ms take 4 s), so there is time to pause it once the engine passes 1000 rpm.
"""
import argparse
import sys

from vehicle_sil_control import ControlError, Launch, LaunchError, Values, ms

THROTTLE = 50.0
ENGINE_STEP = ms(10)


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--launch", required=True, help="the vehicle_sil_launch executable")
    parser.add_argument("config", help="examples/ecu_main/simulation.yaml in the build tree")
    args = parser.parse_args()

    problems = []

    def expect(ok: bool, what: str) -> None:
        print(("ok   " if ok else "FAIL ") + what)
        if not ok:
            problems.append(what)

    with Launch(args.launch, args.config, start_paused=True, speed=0.25, stop_at_ms=1000) as launch:
        with launch.control() as c:
            c.sim.resume()

            # Watch the engine's values while the simulation runs; pause once it passes 1000 rpm.
            for update in c.watch(peers=["Engine"], events=False, operations=False):
                if isinstance(update, Values) and update.values.get("engine.speed", 0) >= 1000:
                    print(f"engine.speed {update.values['engine.speed']} rpm at {update.time.ms:g} ms")
                    break
            else:
                print("FAIL the simulation ended before the engine passed 1000 rpm")
                return 1
            stands = c.sim.pause()
            paused_at = stands.now
            expect(stands.paused and update.time <= paused_at <= ms(800), f"it stands still at {paused_at.ms:g} ms")

            # Write for a time after the one it stands still at (here 1 ms after); it takes effect in
            # the engine's first step from then on. Verify target receipt before stepping on.
            at = paused_at + ms(1)
            seq = c.low.submit_write({"Engine": {"engine.throttle": THROTTLE}}, at=at)
            queued = c.low.wait(seq, until="queued")
            if sorted(t.peer for t in queued.targets) != ["Engine"]:
                print(f"FAIL unexpected targets for seq {seq}: {[t.peer for t in queued.targets]}")
                return 1
            queued.raise_for_status(allow_queued=True)
            stands = c.sim.step(ms(100))
            expect(stands.now == paused_at + ms(100), f"it stands still at {stands.now.ms:g} ms after the step")

            done_op = c.low.wait(seq, until="done")
            if sorted(t.peer for t in done_op.targets) != ["Engine"]:
                print(f"FAIL unexpected targets for seq {seq}: {[t.peer for t in done_op.targets]}")
                return 1
            done = done_op.target("Engine")
            first_step = -(-at // ENGINE_STEP) * ENGINE_STEP
            expect(done.status == "applied" and done.applied_at == first_step,
                   f"the throttle took effect in the engine's step at {first_step.ms:g} ms "
                   f"({done.status} at {done.applied_at})")

            # The time and the values, read in one go: consistent says the values are those of
            # the time it stands still at.
            snap = c.snapshot(["Engine"])
            engine = snap.values["Engine"]
            expect(snap.consistent and snap.time.now == stands.now,
                   f"the snapshot is of {snap.time.now.ms:g} ms (consistent: {snap.consistent})")
            expect(engine.values["engine.throttle"] == THROTTLE and engine.time <= snap.time.now,
                   f"engine.throttle reads {engine.values['engine.throttle']} in the sample of "
                   f"{engine.time.ms:g} ms; engine.speed {engine.values['engine.speed']} rpm")

            # The rest as fast as possible; runs on to the requested stop time.
            speed = c.sim.set_speed(None)
            expect(speed.speed is None and speed.paused, "the speed is max, and it still stands still")
            c.sim.resume()
        result = launch.wait()
        commands = [e["command"] for e in launch.events if e["event"] == "command" and e["source"] == "control_server"]
        expect(commands == ["resume", "pause", "step", "speed", "resume"],
               f"the launcher wrote the commands of the control server as events ({', '.join(commands)})")
    expect(result["result"] == "passed" and result["simulation"] == "reached_stop_at",
           f"the run passed ({result['result']}, {result['simulation']})")
    expect(launch.returncode == 0, f"the launcher exited cleanly ({launch.returncode})")

    print("all as expected" if not problems else f"{len(problems)} not as expected")
    return 0 if not problems else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (LaunchError, ControlError) as e:
        print(f"FAIL {e}")
        sys.exit(1)
