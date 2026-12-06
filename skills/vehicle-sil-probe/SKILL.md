---
name: vehicle-sil-probe
description: >-
  Drive vehicle-sil simulations interactively and iteratively from Python (Code Mode)
  or the vehicle_sil_control CLI. Use for multi-step probes, parameter sweeps,
  conditional stepping, live variable reads/writes, snapshot(settle=True) checks,
  dynamic run_scenario() execution on an existing Run, and offline timeline checks
  with Launch, Serve, Control, SimTime, check_config, write_and_apply, step_until,
  and python -m vehicle_sil_control --json.
---

# Vehicle-SIL Interactive Probing (Code Mode & CLI)

Use the Python SDK (`vehicle_sil_control`) for deterministic, scriptable experiments and multi-run sweeps, or the `--json` CLI for quick live inspection against a running `--control` launcher.

## 1. Runtime requirements (stdlib-only vs native `.canlog` vs gRPC)

| Capability | Dependencies | Command |
|---|---|---|
| `SimTime` (`ms`/`s`/`ns`), `check_config`, `Launch`, `Serve`, `RunHandle`, `run_scenario`, JSON-only / legacy inline `Timeline` & `diff_timelines`, `decode_j1939_id` | Python 3.11+ standard library only (`python3 -S` safe, zero gRPC, zero native library) | `PYTHONPATH=<tools>/python python3 -S script.py` |
| Binary `.canlog` (`CanLogReader`, `diff_can_logs`, `Timeline` on timelines declaring `can_log`, `timeline can`) | Python 3.11+ stdlib (`python3 -S`, zero gRPC) + `vehicle_sil_can_log_c` (bundled under `<tools>/python/vehicle_sil_control/_native/`) | `PYTHONPATH=<tools>/python python3 -S script.py` |
| Live gRPC control (`Control`, `launch.control()`, `run.control()`, live CLI subcommands) | `grpcio` + `protobuf` + generated stubs (`<tools>/python/requirements-control.txt`) | `PYTHONPATH=<tools>/python uv run --no-project --no-build --python '>=3.11,<3.15' --with-requirements <tools>/python/requirements-control.txt python -P script.py` |

On Windows with prebuilt tools, add `--managed-python` after `--no-build`. In a repository checkout without a build yet, build `vehicle_sil_can_log_c` standalone with `cmake -S libs/can_log -B build/can-log-c && cmake --build build/can-log-c`; for live gRPC, run `uv run python script.py` after `uv sync` and `python -m vehicle_sil_control.generate`. Always keep `*.timeline.json` and `*.canlog` paired when copying or sharing (sidecars are verified and opened only when `timeline.json` declares `can_log`).

## 2. Choose `Launch` vs `Serve`

- **`Launch`**: Single run (`serve --once --control`). Use for one-off probes, `manual` participants, fixed `registry_uri`, or `VEHICLE_SIL_TRACE`. Exposes `launch.id`, `launch.control(**options)`, `launch.run_scenario(...)`, and `launch.timeline()`.
- **`Serve`**: Resident launcher (`serve --control`) for sequential runs on one configuration without restarting the launcher. Each `with runner.start(...) as run:` starts fresh at virtual time 0 and provides `run.id`, `run.control(**options)`, `run.run_scenario(...)`, and `run.timeline()`.

## 3. Code Mode probe template

Discover writable variables first with `check_config`, then drive virtual time deterministically using `SimTime`, `write_and_apply`, `step_and_wait` / `run_until_and_wait`, and `step_until`:

```python
from vehicle_sil_control import (
    Launch,
    Serve,
    SimTime,
    WriteError,
    check_config,
    ms,
    ns,
    s,
)

LAUNCHER = "vehicle_sil_launch"
CONFIG = "simulation.yaml"

# 1. Discover variables before starting a run (stdlib-only)
chk = check_config(LAUNCHER, CONFIG)
assert chk.ok, chk.findings
writable = chk.variables(writable=True, include_builtin=False)

# 2. Single-run probe (use Serve(..., control=True) for multi-run sweeps)
with Launch(
    LAUNCHER,
    CONFIG,
    start_paused=True,
    stop_at_ms=2000,
    timeline="probe.timeline.json",
    record=("Engine.engine.speed", "Dashboard.dashboard.engine_speed"),
    record_events=True,
) as launch:
    with launch.control() as c:
        c.sim.wait_paused()  # held before step 0

        # Apply input at t=0 and advance 10 ms; raises WriteError automatically on target failure
        op = c.write_and_apply({"Engine": {"engine.throttle": 50.0}}, at=ms(0), step=ms(10))
        eng_res = op.target("Engine")  # raises KeyError if peer not in operation
        # For manual c.write() + c.wait(), inspect op.ok / op.failed_targets() or call op.raise_for_status()

        # Step deterministically until a predicate holds (collect=True stores each snapshot in res.samples)
        res = c.step_until(
            lambda snap: snap.values["Engine"].values["engine.speed"] >= 1700,
            step=ms(10),
            max_duration=ms(600),
            peers=("Engine", "Dashboard"),
            collect=True,
        )
        assert res.matched, f"not reached after {res.steps} steps (t={res.time.ms} ms, {len(res.samples)} samples)"

        # Advance to an absolute virtual time (1000 ms) and read a settled snapshot at t.now
        t = c.sim.run_until_and_wait(s(1))
        snap = c.snapshot(["Engine", "Dashboard"], builtin=False, settle=True, timeout=5.0)
        assert snap.consistent and snap.settled
        print(t.now.ms, snap.values["Dashboard"].values["dashboard.engine_speed"])

        # Schedule a follow-up write strictly after paused time (never at == paused now)
        op2 = c.write_and_apply(
            {"Engine": {"engine.throttle": 0.0}},
            at=t.now + ns(1),
            step=ms(10),
        )
        assert op2.ok
        c.sim.step_and_wait(ms(200))

    launch.stop()
    run_result = launch.wait()
    with launch.timeline() as tl:  # loads probe.timeline.json (and closes any .canlog reader cleanly)
        print(run_result["result"], tl.summary()["variables"])
```

### `snapshot()` vs `snapshot(..., settle=True)` at a stop time

- **Default `c.snapshot(..., settle=False)`**: Immediate read (`settle_timeout_ms=0`). After `wait_paused()`, `snap.consistent` guarantees every value from steps `< snap.time.now` is included and nothing from steps `> snap.time.now` leaked in, **but** whether a sample produced at `== snap.time.now` has arrived yet is undefined. Use `settle=False` for fast polling or while running.
- **`c.snapshot(..., settle=True, timeout=...)`**: Waits deterministically on the server (default `30.0` s, raises `ControlError` `DEADLINE_EXCEEDED` on expiry) until every requested, connected virtual-time peer **that schedules a sample at `snap.time.now`** (per its `step` and `sample_period`) has published it, then returns with `snap.settled == True`.

```python
t = c.sim.run_until_and_wait(ms(100))
snap = c.snapshot(["Engine", "Dashboard"], builtin=False, settle=True, timeout=5.0)
eng = snap.values.get("Engine")
# Only peers with a sample scheduled at t.now are guaranteed to have eng.time == snap.time.now
assert snap.consistent and snap.settled and eng is not None and eng.time == snap.time.now
```

**Do not assume `settle=True` creates a sample when none is scheduled**: For off-grid stop times, unsampled steps (`sample_period > step`), the pre-start `--start-paused` hold (`running == False`), disconnected peers (`snap.peers[name].connected == False`), peers without an Agent, or real-time peers, `settle=True` returns immediately with `settled=True` and **zero wait**—the sample timestamp `snap.values[peer].time` stays at the peer's previous sampled step (or the peer is absent from `snap.values`). Always verify `snap.peers[peer].connected` and `snap.values[peer].time` when judging a stop-time sample.

Multi-run sweep skeleton with `Serve`:

```python
with Serve(LAUNCHER, CONFIG, control=True) as runner:
    for throttle in (20.0, 50.0, 80.0):
        with runner.start(
            start_paused=True,
            stop_at_ms=1000,
            timeline=f"t{int(throttle)}.timeline.json",
            record=("Engine.engine.speed",),
        ) as run:
            with run.control() as c:
                c.sim.wait_paused()
                c.write_and_apply({"Engine": {"engine.throttle": throttle}}, at=ms(0), step=ms(10))
                c.sim.run_until_and_wait(ms(500))
                print(throttle, c.snapshot(["Engine"], settle=True).values["Engine"].values["engine.speed"])
            run.stop()
            run.wait()
            with run.timeline() as tl:
                print(tl.stats(variables=["Engine.engine.speed"]))
```

### Run scenarios on an existing Run (`allow_scenarios=True`)

When you want to keep one live simulation and ECU state across multiple checks—for example, warm up with manual writes, run a YAML scenario, inspect, then run another—start the Run with `allow_scenarios=True` and submit scenarios via `launch.run_scenario(...)` or `run.run_scenario(...)` (stdlib-only, works with `control=False` or `control=True`):

```python
with Launch(
    LAUNCHER,
    CONFIG,
    allow_scenarios=True,
    speed="max",
    timeline="session.timeline.json",
    record=("Engine.engine.speed", "Dashboard.dashboard.engine_speed"),
) as launch:
    launch.wait_for_event("phase", phase="running")

    res = launch.run_scenario(scenario="scenarios/throttle_step.yaml", wait=True, timeout=30.0)
    print(res["scenario_id"], res["scenario"]["status"], res["scenario"]["start_ms"])
    # On failure, inspect failed steps directly from res["scenario"]["steps"] (each failed step has "failure")

    launch.stop()
    run_result = launch.wait()
    print(run_result["result"], [e["scenario"]["status"] for e in run_result["scenarios"]])
```

Key rules for dynamic scenarios:
- **Where verdicts live**: `run_scenario(..., wait=True)` (or `wait_scenario()`) returns the `scenario_result` event dict (`res["scenario_id"]`, `res["scenario"]["status"]`, `res["scenario"]["start_ms"]`, `res["scenario"]["over_at_ms"]`, `res["scenario"]["steps"]`). At run end, `run_result["scenarios"]` holds every executed dynamic scenario in order, `run_result["findings"]` includes `[scenario #<id>]` findings, and any dynamic failure makes `run_result["result"] == "failed"`.
- **Not recorded in `--timeline`**: Dynamic scenario verdicts, `steps[]`, and scenario input lines are **not** written into `--timeline` (`tl.summary()["scenario"]` stays `None`). A timeline on an `allow_scenarios=True` run records only explicitly requested `record`, `record_events`, or `record_can` data.
- **When accepted and what is forbidden**: `run_scenario()` requires `phase == "running"` (refused with `not-set-up` during the pre-start `--start-paused` hold). If the simulation is paused mid-run, pass `wait=False`, advance or resume virtual time, then call `wait_scenario()`. `allow_scenarios=True` cannot be combined with static `scenario=`, `case=`, `after_scenario="pause"`, or `record_after_fail_ms=`. Dynamic scenarios also reject `faults:` (`scenario-faults-dynamic`) and `parameter` writes.
- **Control write lock**: While a dynamic scenario runs, `Control.write()` fails with `scenario-running`. Writes unlock automatically once `scenario_result` arrives; before sending an immediate manual `c.write()`, wait for `launch.wait_for_event("state", after=res, scenario=False)` (or `run.wait_for_event(...)`).

## 4. Live Control CLI (`--json`)

Connect to a running `vehicle_sil_launch run --control <addr>` or `serve --control <addr>` session (`--json` works before or after any subcommand):

```sh
export VEHICLE_SIL_CONTROL_SERVER=127.0.0.1:8510
# Against `serve`, also export VEHICLE_SIL_CONTROL_RUN=<run_id> (or pass --run <id>)
# With auth/TLS, set VEHICLE_SIL_CONTROL_TOKEN and VEHICLE_SIL_CONTROL_ROOT_CERT

python -m vehicle_sil_control peers --json
python -m vehicle_sil_control show Engine --no-builtin --var engine.throttle --var engine.speed --json
python -m vehicle_sil_control snapshot Engine Dashboard --no-builtin --json
python -m vehicle_sil_control snapshot Engine Dashboard --no-builtin --var engine.speed --json

# Paused flow: queue the write first, advance time, then inspect the operation seq returned by `set --json`
python -m vehicle_sil_control set Engine engine.throttle=50 --at-ms 100 --wait queued --json
python -m vehicle_sil_control run-until 500 --json
python -m vehicle_sil_control operation <seq> --json
python -m vehicle_sil_control step 10 --json

# Running flow (simulation is advancing): --wait done waits until applied
# python -m vehicle_sil_control set Engine engine.throttle=50 --at-ms 600 --wait done --json
python -m vehicle_sil_control pause --wait --json
python -m vehicle_sil_control stop --json
```

`set` exits with code 1 when `--wait` is `queued` or `done` and any target fails (`invalid`, `late`, `rejected`, `cancelled`, `busy`, `unknown`, `disconnected`).

## 5. Boundary rules and pitfalls

- **`SimTime` on `Control` / `c.sim` vs `*_ms: int` on `Launch` / `Serve`**: Every virtual-time or duration argument on `Control` / `c.sim` (`at`, `step`, `duration`, `max_duration`) requires a `SimTime` (`ms(x)`, `s(x)`, `ns(x)`, `SimTime.from_ms/from_s/from_ns`; read `.ns`, `.ms`, `.s`) and rejects bare `int` with `TypeError`. Conversely, all `*_ms` arguments on `Launch`, `Serve`, and `Serve.start` (`stop_at_ms`, `late_tolerance_ms`, `record_after_fail_ms`, `timeout_ms`, `describe_timeout_ms`, `participant_start_timeout_ms`, `participant_stop_timeout_ms`, `events_stall_ms`) take integer milliseconds (`int`, matching the JSON wire format) and reject `SimTime` with `TypeError` (pass `stop_at_ms=2000`, not `stop_at_ms=ms(2000)`).
- **Avoid `at == paused_now` after simulation start**: Once paused at virtual time `P` after step 0, some ECUs have already executed their step at `P`. A write with `at=P` (or without `at`) can return `late` (default `late="reject"`) or vary across runs—and `write_and_apply()` forwards `at` unchanged (`step=...` advances time so `done` does not deadlock, it does not shift `at`). Schedule `at=P + ns(1)` (or pass `late="apply_next"`) together with `write_and_apply(..., at=P + ns(1), step=...)`. Only the pre-start `--start-paused` hold accepts `at=ms(0)` before step 0.
- **Do not `wait(seq, until="done")` while paused**: Queued writes are decided inside an ECU step. Calling `wait(seq, until="done")` on a paused simulation blocks until timeout. Use `write_and_apply(..., step=...)`, or `wait(seq, until="queued")` → advance time → `wait(seq, until="done")`.
- **Bind `Control` to one run**: Against `Serve`, always obtain `Control` via `run.control()` (or `Control.for_current_run()` / `--run`). Unbound calls fail with `run-required`; stale handles fail with `run-changed`.
- **Writes during `--scenario` or `run_scenario`**: Live writes fail with `scenario-running` while a static or dynamic scenario is active, until static `--after-scenario pause` handover (`handed_over: true`) or dynamic `scenario_result` completion (`state.scenario == false`).
- **Determinism comparisons**: `builtin=False` / `--no-builtin` drops all built-in variables (including deterministic `ecu.connected`, `peer.steps`, `j1939.*`). To compare runs for determinism, keep `builtin=True` and exclude only the two wall-clock metrics `peer.speed` and `peer.app_time_max_us`.
- **Manual-run timelines require a recording selector**: Passing `timeline=...` without `scenario=...` fails with a usage error unless at least one of `record`, `record_events=True`, or `record_can=True` is set.
- **External bridges (`--connect` / `role: bridge`)**: Time-control calls (`pause`, `step`, `run_until`, non-1 `speed`) fail with `outside-real-time` unless the run was started with `--time-policy free`.
- **CAN query matching and pagination (`c.query_can_frames` / `tl.can_frames`)**: SDK and CLI CAN ID / PGN / SA / DA filters perform **exact numeric match** (unlike GUI `/can` hex-prefix search), and SDK accepts `pgns=[...]` for multiple PGNs. Never treat an empty `items == []` page as "no matches" when `scan_limited == True` (`has_more == True`, `cursor_seq != None`)—continue paging with `after_seq=page["cursor_seq"]` (or `before_seq=...` for `backward`). Distinguish `requested_evicted` (loss in the requested query range) from `retention["dropped_frames"]` (recording-wide eviction count), and cross-check `faults[]`, receiver `events[]`, and ECU variables before concluding a frame was processed by the receiving ECU.
