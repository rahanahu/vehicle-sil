# SPDX-License-Identifier: MIT
import sys

from vehicle_sil_control import Launch, ms

launcher, config = sys.argv[1], sys.argv[2]                   # vehicle_sil_launch and simulation.yaml

# Starts "vehicle_sil_launch serve --once" with its control server, paused before the first step.
with Launch(launcher, config, start_paused=True) as launch:
    with launch.control() as c:
        op = c.write(updates={"Engine": {"engine.throttle": 50.0}}, step=ms(500))  # apply and run 500 ms
        assert op.target("Engine").applied_at == ms(0)        # applied in the step at 0 ms
        snap = c.snapshot(["Engine"])                         # time and values at the pause
        values = snap.values["Engine"].values
        print(f"at {snap.time.now.ms:g} ms: engine.throttle = {values['engine.throttle']}, "
              f"engine.speed = {values['engine.speed']}")
