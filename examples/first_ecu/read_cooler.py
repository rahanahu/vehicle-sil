# SPDX-License-Identifier: MIT
from vehicle_sil_control import Launch, ms

# Starts "vehicle_sil_launch serve --once simulation.yaml" with its control server, paused before the first step.
with Launch("vehicle_sil_launch", "simulation.yaml", start_paused=True) as launch:
    with launch.control() as c:
        op = c.write(updates={"Cooler": {"cooler.target": 22.0}}, step=ms(500))  # apply and run 500 ms
        assert op.target("Cooler").applied_at == ms(0)        # applied in the step at 0 ms
        snap = c.snapshot(["Cooler"])                         # time and values at the pause
        values = snap.values["Cooler"].values
        print(f"at {snap.time.now.ms:g} ms: cooler.target = {values['cooler.target']}, "
              f"cooler.temperature = {values['cooler.temperature']}")
