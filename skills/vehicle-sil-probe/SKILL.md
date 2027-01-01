---
name: vehicle-sil-probe
description: >-
  Drive vehicle-sil simulations interactively and iteratively from Python (Code Mode)
  or the vehicle_sil_control CLI. Use for multi-step probes, parameter sweeps,
  conditional stepping, live variable reads/writes, snapshot(settle=True) checks,
  live CAN and reconstructed J1939 observation/decode (can, j1939, --codec,
  CanCodecRegistry), dynamic run_scenario() execution on an existing Run, offline
  timeline checks, and handing off recorded runs to vehicle-sil-debug.
---

# Vehicle-SIL Interactive Probing (Code Mode & CLI)

Use the Python SDK (`vehicle_sil_control`) for deterministic, scriptable experiments and multi-run sweeps, or the `--json` CLI for quick live inspection against a running `--control` launcher.

## 1. Runtime requirements (stdlib-only vs native `.canlog` vs gRPC)

| Capability | Dependencies | Command |
|---|---|---|
| `SimTime` (`ms`/`s`/`ns`), `check_config`, `Launch`, `Serve`, `RunHandle`, `run_scenario`, JSON-only / legacy inline `Timeline` & `diff_timelines`, `decode_j1939_id`, `dbc_to_codec_json`, `can_export` import | Python 3.11+ standard library only (`python3 -S` safe, zero gRPC, zero native library) | `PYTHONPATH=tools/current/python python3 -S script.py` (or `.venv/bin/python script.py`) |
| Binary `.canlog` & offline signal decode/export (`CanLogReader`, `diff_can_logs`, `CanCodecRegistry` with `.dbc`/canonical `.json`, `export_can_log`/`AscWriter`, `Timeline` on timelines declaring `can_log`, `timeline can`/`j1939`/`export`) | Python 3.11+ stdlib (`python3 -S`, zero gRPC) + `vehicle_sil_can_log_c` (bundled under `tools/current/python/vehicle_sil_control/_native/`) | `tools/current/bin/vehicle-sil-control timeline ...` or `PYTHONPATH=tools/current/python python3 -S script.py` |
| Live gRPC control, live CAN/J1939 CLI & YAML codecs/migration (`Control`, `launch.control()`, `run.control()`, live CLI `peers`/`show`/`snapshot`/`set`/`can`/`j1939` with `.dbc`/`.yaml`/`.yml`/canonical `.json` `--codec`, `migrate-check`) | `grpcio` + `protobuf` + `PyYAML` + generated stubs (installed into `.venv` by `python3 get_tools.py --setup-venv`) | `tools/current/bin/vehicle-sil-control ...` or `.venv/bin/python script.py` (Windows: `.venv\Scripts\python script.py`) |

In a packaged-tools project, run `python3 get_tools.py --setup-venv` once to create `.venv` with `tools/current/python/requirements-control.txt` (`grpcio`, `protobuf`, `PyYAML`) and `vehicle_sil_tools.pth`, then use `tools/current/bin/vehicle-sil-control` (which runs offline stdlib/native `timeline` commands with `python3 -S -P` and uses `.venv` for gRPC / `.yaml` / `migrate-check`) and `.venv/bin/python script.py`. **Codec PyYAML & format note**: `vehicle-sil-control` keeps `dependencies = []` (`python3 -S` stdlib-only at import time) and declares optional extras `[grpc]` and `[yaml]` (`PyYAML`). `.dbc` and canonical `.json` (`schema_version: 1`, produced by `dbc_to_codec_json()` or `yaml_to_codec_json()`) require zero PyYAML (`python3 -S` safe), whereas `.yaml`/`.yml` codecs (`vehicle_sil_codec: 1`, `schema/codec.schema.json`—do not save as `.json`) and `migrate-check` lazily import PyYAML.

**Fallback (manual `uv` or source checkout)**: Without `.venv`, run `PYTHONPATH=tools/current/python uv run --no-project --no-build --python '>=3.11,<3.15' --with-requirements tools/current/python/requirements-control.txt python -P script.py` (add `--managed-python` after `--no-build` on Windows). In a repository source checkout without packaged tools, build `vehicle_sil_can_log_c` standalone (`cmake -S libs/can_log -B build/can-log-c && cmake --build build/can-log-c`), run `uv sync && uv run python -m vehicle_sil_control.generate` (if the source checkout is **read-only**, generate stubs into a writable directory with `uv run python -m vehicle_sil_control.generate --out <dir>` — setting `UV_PROJECT_ENVIRONMENT=<venv-dir>` as well if `.venv` is not already built — and set `VEHICLE_SIL_CONTROL_STUBS=<dir>`), and invoke `PYTHONPATH=python python3 [-S] ...` or `uv run python script.py`. Always keep `*.timeline.json` and `*.canlog` paired when copying or sharing (sidecars are verified and opened only when `timeline.json` declares `can_log`).

## 2. Choose `Launch` vs `Serve`

- **`Launch`**: Single run (`serve --once --control`; Control Server is enabled by default with `address="0"`, so there is no `control=True` parameter). Use for one-off probes, `manual` participants, fixed `registry_uri`, or `VEHICLE_SIL_TRACE`. Exposes `launch.id`, `launch.control(**options)`, `launch.run_scenario(...)`, and `launch.timeline()`.
- **`Serve`**: Resident launcher (`serve --control`) for sequential runs on one configuration without restarting the launcher. Each `with runner.start(...) as run:` starts fresh at virtual time 0 and provides `run.id`, `run.control(**options)`, `run.run_scenario(...)`, and `run.timeline()`.

## 3. Code Mode probe template

Discover writable variables first with `check_config`, then choose the right API surface by intent:

| Intent | API | Behavior / guarantee |
|---|---|---|
| Normal write while paused or in initial hold | `op = c.write(updates=data, step=ms(10))` or `until=ms(100)` | Verifies every target applied and the real stop (`time_epoch + 1`, exact target). Initial hold applies at `0 ms` (`until=ms(0)` allowed); post-start paused `P` sends `at = P + ns(1)`, `late="reject"`. Raises `WriteError` (`stage`, `outcome`, `seq`, `operation`, `failed`). |
| Strict sample at current real stop | `s = c.sample("Hyd", at=ms(30), timeout=5)` | Single `GetSnapshot(settle=True, stable_stop=True)` with no stepping or rounding. Rejects initial hold and older samples even when `settled=True`. Returns frozen, slotted `Sample` (`time_epoch: int`). |
| Step until predicate (test advances time) | `r = c.step_until(pred, peers=["Hyd"], step=ms(10), max_duration=ms(25), timeout=5)` | Sole time control only. Uses normal `Step` + `WaitPaused` + `verify_stop` + strict `GetSnapshot(settle=True, stable_stop=True)`. Predicate must return built-in `bool`; read `r.time` and `r.snapshot` after checking `r.matched`. |
| Wait until predicate (external system moves time) | `after = c.wait_until("Engine", pred, after=before, timeout=5)` | Zero time commands (`settle=False`, `stable_stop=False`). Predicate receives read-only `Mapping` and must return built-in `bool`. Returns frozen, slotted `Sample` (`time_epoch=None`). |
| Normal write while free-running | `op = c.write(updates=data)` | Checks `GetTime` is actively running, then writes (`apply_next`) and waits `done` without changing time (refuses with `preflight/not-sent` and 0 Writes if paused/holding). |
| Own advance or immediate pause | `c.sim.step(dur)`, `c.sim.run_until(at)`, `c.sim.pause()` | Advances/pauses and waits for its own verified real stop (`TimeState`). **Never** stack `c.low.wait_paused()` after these. |
| Passive wait for external pause (stdin/GUI/handover) | `c.low.wait_paused(timeout=...)` | Sends 1 `WaitPaused` and **0 mutating RPCs**. Returns immediately if already paused or in initial hold (confirm external command acceptance first so you do not pick up initial hold 0). Never replace with `c.sim.pause()`. |
| Pause reservation without arrival/resume | `c.low.pause(at=t)` | Schedules `pause_target` and returns acceptance `TimeState`; does not wait for arrival or auto-resume. |
| Low-level explicit `at`/`late`, receipt check, or recovery lookup | `c.low.submit_write(data, at=..., late="reject")`, `c.low.wait(seq, until="queued"\|"done")`, `c.low.operation(seq)` | Default `late` is `"reject"`. Inspect target peers/status (or call `op.raise_for_status(allow_queued=...)`) before advancing; `low.operation(seq)` inspects an in-progress or completed `seq` on the same pinned Run. |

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
    with launch.control() as c:  # already prepared in initial hold at 0 ms and pinned to launch.id
        # Apply input at t=0 and advance 10 ms; raises WriteError on target failure or unverified stop
        op = c.write(updates={"Engine": {"engine.throttle": 50.0}}, step=ms(10))
        assert op.target("Engine").applied_at == ms(0)  # per-target apply time (distinct from stop time)

        # Step deterministically until a predicate holds (explicit non-empty peers, built-in bool)
        r = c.step_until(
            lambda snap: snap.values["Engine"].values["engine.speed"] >= 1700,
            peers=["Engine", "Dashboard"],
            step=ms(10),
            max_duration=ms(600),
            collect=True,
            timeout=5.0,
        )
        assert r.matched, f"not reached after {r.steps} steps (t={r.time.ms} ms, {len(r.samples)} samples)"
        reached_at = r.time
        speed = r.snapshot.values["Engine"].values["engine.speed"]

        # Advance to an absolute virtual time (1000 ms) and sample Engine at that exact stop
        t = c.sim.run_until(s(1))
        eng = c.sample("Engine", at=t.now, timeout=5.0)
        assert eng.time == s(1)
        print(reached_at.ms, speed, eng.values["engine.speed"])

        # Post-start paused write automatically schedules at P + ns(1) with late="reject"
        op2 = c.write(updates={"Engine": {"engine.throttle": 0.0}}, step=ms(10))
        assert op2.target("Engine").applied_at == t.now + ms(10)
        c.sim.step(ms(200))

    launch.stop()
    run_result = launch.wait()
    with launch.timeline() as tl:  # loads probe.timeline.json (and closes any .canlog reader cleanly)
        print(run_result["result"], tl.summary()["variables"])
```

### Choosing `sample()`, `step_until()`, vs `wait_until()`

First identify who advances time: **stopped point** -> `sample()`, **test advances time** -> `step_until()`, **external system moves time** -> `wait_until()`. Timeouts are wall-clock seconds (`float`); `ms()` is a virtual time or duration.

```python
# Hyd samples every cycle and 30 ms lies on a real stop/sample grid
c.sim.run_until(ms(30))
oil = c.sample("Hyd", at=ms(30))
assert oil.values["pressure"] >= 12, (oil.run, oil.peer, oil.time, oil.sequence)
```

```python
# Only this test advances time. 10 ms control grid: from 100 -> 100, 110, 120 (never 130)
r = c.step_until(lambda s: s.values["Hyd"].values["pressure"] >= 12,
                 peers=["Hyd"], step=ms(10), max_duration=ms(25), timeout=5)
assert r.matched, (r.steps, r.time, r.snapshot.time.time_epoch)
reached_at = r.time
pressure = r.snapshot.values["Hyd"].values["pressure"]
```

```python
# Coordinate in real time with another simulator. Independent wall-clock budget per phase
before = c.wait_until("Engine", lambda v: v["rpm"] == 0, timeout=5)
monitor.start()
after = c.wait_until("Engine", lambda v: v["rpm"] >= 900, after=before, timeout=5)
assert after.sequence > before.sequence
```

Rules for these three APIs:
- **Built-in `bool` only**: Both `step_until()` and `wait_until()` require `type(answer) is bool` (`True` or `False`). Never return a list such as `[False]` (truthy in Python—raises `TypeError` immediately); aggregate multiple conditions with `all(...)` / `any(...)`.
- **Sole time control during `step_until()`**: Never issue another time command while `step_until()` runs (a competing command can cause an extra step before reporting `stop-unverified` / `stop-changed` / `foreign-stop`).
- **Stateless, read-only predicates**: Keep predicates free of side effects, state, and time commands; check `r.matched`, then read `r.time` and `r.snapshot` instead of stashing timestamps inside predicates.
- **No timestamp inference or held-value substitution**: Never infer sample time from `applied_at` (A5 input apply time), never hardcode ECU periods (`t % period == 0`) to assume a sample exists, and distinguish **stop time**, **physical sample time**, and **Timeline held value (ZOH)**. When a test requires a physical sample at an exact timestamp `at`, use `c.sample(peer, at=...)` first and treat time mismatch (`wrong-sample-time` / `wrong-stop`) as inconclusive / non-zero exit (a Timeline's `value_at()` or C2 `--check-at-ms` returns held values up to `last_ms` rather than proving an interior physical sample). Use `ms()` for virtual durations and numbers (`float`) for wall-clock seconds.
- **Check optional timestamps with `is not None` (`0 ms` is falsy)**: `bool(ms(0))` is `False` (and numeric `0` / `0.0` is falsy). Always write `op.target("Engine").applied_at is not None` or `start_ms is not None` instead of `if applied_at:`.
- **`c.sim.resume()` takes no arguments**: Call `c.sim.resume()` directly (do not pass `timeout=`, unlike `step()`, `run_until()`, `pause()`, `sample()`, `step_until()`, and `wait_until()`).
- **Distinguish unmatched vs exceptions**: `matched=False` is a normal outcome; `ControlError` (`DEADLINE_EXCEEDED`, `stop-unverified`, etc.) and predicate exceptions are errors—never auto-resend time commands. For passive pause waiting alone, use `c.low.wait_paused()`.

### `snapshot()` vs `snapshot(..., settle=True)` at a stop time

- **Default `c.snapshot(..., settle=False)`**: Immediate read (`settle_timeout_ms=0`). After a verified stop (`c.sim.step()`, `c.sim.run_until()`, `c.sim.pause()`, or `c.low.wait_paused()`), `snap.consistent` guarantees every value from steps `< snap.time.now` is included and nothing from steps `> snap.time.now` leaked in, **but** whether a sample produced at `== snap.time.now` has arrived yet is undefined. Use `settle=False` for fast polling or while running.
- **`c.snapshot(..., settle=True, timeout=...)`**: Waits deterministically on the server (default `30.0` s, raises `ControlError` `DEADLINE_EXCEEDED` on expiry) until every requested, connected virtual-time peer **that schedules a sample at `snap.time.now`** (per its `step` and `sample_period`) has published it, then returns with `snap.settled == True`.

```python
t = c.sim.run_until(ms(100))
snap = c.snapshot(["Engine", "Dashboard"], builtin=False, settle=True, timeout=5.0)
eng = snap.values.get("Engine")
# Only peers with a sample scheduled at t.now are guaranteed to have eng.time == snap.time.now
assert snap.consistent and snap.settled and eng is not None and eng.time == snap.time.now
```

**Do not assume `settle=True` creates a sample when none is scheduled**: For off-grid stop times, unsampled steps (`sample_period > step`), the pre-start `--start-paused` hold (`running == False`), disconnected peers (`snap.peers[name].connected == False`), peers without an Agent, or real-time peers, `settle=True` returns immediately with `settled=True` and **zero wait**—the sample timestamp `snap.values[peer].time` stays at the peer's previous sampled step (or the peer is absent from `snap.values`). Always verify `snap.peers[peer].connected` and `snap.values[peer].time` when judging a stop-time sample.

Multi-run sweep skeleton with `Serve` (confirm cleanup/readiness after every run and abort the batch on unconfirmed cleanup or `ServeError` instead of starting the next case — see `examples/launch_control/continuous_cases.py` for the full CI-safe batch pattern):

```python
from vehicle_sil_control import Serve, ms

reusable_states = {"ready", "unprepared"}
with Serve(LAUNCHER, CONFIG, control=True) as runner:
    for throttle in (20.0, 50.0, 80.0):
        with runner.start(
            start_paused=True,
            stop_at_ms=1000,
            timeline=f"t{int(throttle)}.timeline.json",
            record=("Engine.engine.speed",),
        ) as run:
            with run.control() as c:
                c.write(updates={"Engine": {"engine.throttle": throttle}}, step=ms(10))
                c.sim.run_until(ms(500))
                eng = c.sample("Engine", at=ms(500), timeout=5.0)
                print(throttle, eng.values["engine.speed"])
            result = run.stop()  # raises ServeError on reap-unconfirmed; do NOT catch and continue!
            if result.get("ok") is not True:
                raise RuntimeError(f"run {run.id} failed: {result.get('result')}")
            status = run.status or {}
            reusable = (
                run.launcher_ends is False
                and not result.get("reap_unconfirmed")
                and not any(p.get("reap_unconfirmed") for p in result.get("participants", ()))
                and status.get("launcher_state") in reusable_states
                and status.get("active_run_id") is None
                and (status.get("launcher_allowed") or {}).get("run", {}).get("ok") is True
            )
            with run.timeline() as tl:
                print(tl.stats(variables=["Engine.engine.speed"]))
            if not reusable:
                raise RuntimeError(f"cleanup/readiness unconfirmed after run {run.id}: {status}")

if runner.returncode != 0:
    raise RuntimeError(f"resident launcher exited with {runner.returncode}")
```

**Batch-loop safety rule**: Never catch `ServeError` (for example `reason="reap-unconfirmed"`) or an unconfirmed cleanup/readiness state as an ordinary case failure and proceed to the next case. Normal scenario/observation `FAIL` with confirmed cleanup (`reusable == True`) may continue; unconfirmed cleanup or non-reusable state must abort the loop immediately and exit non-zero. Always check `runner.returncode == 0` after `with Serve(...)` (and `launch.returncode == 0` after `with Launch(...)`) before recording overall PASS.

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
- **Where verdicts live**: `run_scenario(..., wait=True)` (or `wait_scenario()`) returns the `scenario_result` event dict (`res["scenario_id"]`, `res["scenario"]["status"]`, `res["scenario"]["start_ms"]`, `res["scenario"]["over_at_ms"]`, `res["scenario"]["steps"]`, including `can_evidence` on decided `expect_can` steps). At run end, `run_result["scenarios"]` holds every executed dynamic scenario in order, `run_result["findings"]` includes `[scenario #<id>]` findings, and any dynamic failure makes `run_result["result"] == "failed"`.
- **CAN assertions in dynamic scenarios**: `allow_scenarios=True` automatically taps CAN networks so `expect_can` steps work even when `record_can=False` (with TP history seeded up to scenario start). Enable `record_can=True` if you also want `.canlog` `first_seq`/`seq` links in `can_evidence` or live `can`/`j1939` queries.
- **Not recorded in `--timeline`**: Dynamic scenario verdicts, `steps[]`, and scenario input lines are **not** written into `--timeline` (`tl.summary()["scenario"]` stays `None`). A timeline on an `allow_scenarios=True` run records only explicitly requested `record`, `record_events`, or `record_can` data.
- **When accepted and what is forbidden**: `run_scenario()` requires `phase == "running"` (refused with `not-set-up` during the pre-start `--start-paused` hold). If the simulation is paused mid-run, pass `wait=False`, advance or resume virtual time, then call `wait_scenario()`. `allow_scenarios=True` cannot be combined with static `scenario=`, `case=`, `after_scenario="pause"`, or `record_after_fail_ms=`. Dynamic scenarios also reject `faults:` (`scenario-faults-dynamic`) and `parameter` writes.
- **Control write lock**: While a dynamic scenario runs, `c.write()` / `c.low.submit_write()` fails with `scenario-running`. Writes unlock automatically once `scenario_result` arrives; before sending an immediate manual write, wait for `launch.wait_for_event("state", after=res, scenario=False)` (or `run.wait_for_event(...)`).

## 4. Live Control CLI (`--json`)

Connect to a running `vehicle_sil_launch run --control <addr>` or `serve --control <addr>` session using `tools/current/bin/vehicle-sil-control` (or `vehicle-sil-control` with `tools/current/bin` on `PATH`; `--json` works before or after any subcommand, and `.venv` from `python3 get_tools.py --setup-venv` is detected automatically):

```sh
export VEHICLE_SIL_CONTROL_SERVER=127.0.0.1:8510
# Against `serve`, also export VEHICLE_SIL_CONTROL_RUN=<run_id> (or pass --run <id>)
# With auth/TLS, set VEHICLE_SIL_CONTROL_TOKEN and VEHICLE_SIL_CONTROL_ROOT_CERT

tools/current/bin/vehicle-sil-control peers --json
tools/current/bin/vehicle-sil-control show Engine --no-builtin --var engine.throttle --var engine.speed --json
tools/current/bin/vehicle-sil-control snapshot Engine Dashboard --no-builtin --json
tools/current/bin/vehicle-sil-control snapshot Engine Dashboard --no-builtin --var engine.speed --json

# Paused flow: queue the write first (`set` never advances time), advance time, then inspect the operation seq on the same Run
tools/current/bin/vehicle-sil-control --run <run_id> set Engine engine.throttle=50 --at-ms 100 --wait queued --json
tools/current/bin/vehicle-sil-control --run <run_id> run-until 500 --json
tools/current/bin/vehicle-sil-control --run <run_id> operation <seq> --json
tools/current/bin/vehicle-sil-control --run <run_id> step 10 --json

# Running flow (simulation is advancing): --wait done waits until applied
# tools/current/bin/vehicle-sil-control set Engine engine.throttle=50 --at-ms 600 --wait done --json
tools/current/bin/vehicle-sil-control pause --wait --json
tools/current/bin/vehicle-sil-control stop --json
```

`set` never advances simulation time (default `--wait queued`, default late policy `reject`, `--apply-late` for `apply_next`). It exits with code `2` on invalid input before connecting (decimal leading-zero integers like `010` parse as decimal `10`, explicit `0o10` as octal `8`, out-of-`int64` integers are rejected without falling back to float/enum) and code `1` on target failure, refusal, timeout, or verification mismatch while preserving known `seq`, `run`, and per-target results. Separate CLI invocations do not inherit a previous command's Run ID—pass `--run <id>` (or `VEHICLE_SIL_CONTROL_RUN`) when following up with `operation <seq>`.
- **RBAC & `--json` top-level shapes**: When `--control-credentials` is enabled, global `stop --json` requires an `admin` role token (`operator` tokens are rejected with `PERMISSION_DENIED` `"the role operator may not stop"`, whereas `vehicle-sil-reason: admin-required` applies to individual `StopPeer` when stopping the last live virtual ECU in a time-locked run). `peers --json` returns a top-level JSON list whose elements use key `"participant"`, and `time --json` / `show --json` omit `"run"` (unlike `set --json` and `operation --json`).

### Live CAN / reconstructed J1939 observation and `--codec` decode

When the live run was started with `--record-can --control` (`record_can=True`), query the live ring buffer with `can` (raw wire frames) and `j1939` (reconstructed 1-message = 1-row across single-frame, BAM, and RTS/CTS) using the exact same filter, compaction, and `--codec` contract as offline `timeline can` / `timeline j1939`:

```sh
# 1. Check live CAN ring retention and per-network drops first
tools/current/bin/vehicle-sil-control can --summary --json

# 2. Raw CAN wire frames (--pgn/--pgn-prefix match raw 29-bit headers like TP.CM 0xEC00 / TP.DT 0xEB00; --id-prefix matches CAN IDs) and per-ID latest
tools/current/bin/vehicle-sil-control can --network CAN1 --pgn 0xEC00 --json
tools/current/bin/vehicle-sil-control can --network CAN1 --pgn-prefix F00 --json
tools/current/bin/vehicle-sil-control can --network CAN1 --id-prefix 0x10 --codec raw.dbc --json
tools/current/bin/vehicle-sil-control can --latest --network CAN1 --codec raw.dbc --json

# 3. Reconstructed J1939 messages (--pgn matches original payload PGNs; compact list omits frames[] and caps >16 B data)
tools/current/bin/vehicle-sil-control j1939 --network CAN1 --pgn 0x1FF20 --codec wide20.dbc --json
tools/current/bin/vehicle-sil-control j1939 --network CAN1 --transport rts_cts --status aborted_by_sender --codec wide20.dbc --json

# 4. Drill into ONE reconstructed message by first_seq (full 1-1785 B payload, decoded signals, constituent raw frames[])
tools/current/bin/vehicle-sil-control j1939 --detail 3 --codec CAN1=wide20.dbc --json
```

Key live CAN/J1939 rules:
- **Python SDK equivalents on `Control`**: `c.can_summary()`, `c.query_can_frames(...)`, `c.can_buckets(...)`, `c.can_latest(...)`, `c.query_can_j1939_messages(...)`, and `c.get_can_j1939_message_detail(first_seq)` (live server caps `limit <= 2000`, `scan_limit_chunks <= 256`). Pair with `CanCodecRegistry` (`register_file` / `register_dbc` / `register_yaml` / `register_json`, `decode_frame(item)`, `decode_j1939_message(item)`) for programmatic decoding.
- **`--codec` and `--dbc-mode`**: Repeat `--codec <NETWORK>=<FILE>` (`.dbc`, `.yaml`, `.yml`, or canonical `.json`; bare `<FILE>` is allowed only when a single `--network` is passed — always pass `<NETWORK>=<FILE>` with `--detail`) and `--dbc-mode {auto,raw,j1939}`. YAML codec files must declare `vehicle_sil_codec: 1` (`schema/codec.schema.json`) and follow the YAML 1.2 Core input contract (`on`/`off`/`yes`/`no` as strings, decimal without leading zeros or lowercase `0x` hex, no `010`/`0b`/`0o`/`1_000`/`<<` merge/anchors, exact rational `scale`/`offset`/`min`/`max` strings such as `"1/8"`, and `proprietary_a: {}` instead of `null` on other optional fields; `tools/current/bin/vehicle-sil-control migrate-check <file>` inspects legacy files using `.venv` from `python3 get_tools.py --setup-venv`, or `PYTHONPATH=python uv run python -m vehicle_sil_control migrate-check <file>` in a source checkout). Canonical `.json` codecs use a separate `schema_version: 1` format produced by `dbc_to_codec_json()` or `yaml_to_codec_json()`. Decoded output returns exact 64-bit decimal strings (`raw`, `raw_min`, `raw_max`) + `raw_hex`, decodes >8 B TP payloads, and suppresses physical values (`decoded.status == "transfer_incomplete"`, `signals: []`) on incomplete/aborted TP transfers.

## 5. Handoff to `vehicle-sil-debug` for post-run analysis

Live `can` / `j1939` is ideal for interactive checks while stepping, whereas post-run root-cause triage, Vector ASC export (`timeline export` is unavailable while the live ring is open), and before/after diffs belong in `vehicle-sil-debug` (offline, zero gRPC):

1. Start the probe with `record_can=True` (`--record-can`) and `timeline="probe.timeline.json"` (plus `record_events=True` and targeted `record=(...)` if needed).
2. Stop and finalize the run cleanly (`launch.stop(); launch.wait()`, `run.stop(); run.wait()`, or `tools/current/bin/vehicle-sil-control stop --json`) so the `.canlog` footer closes cleanly (`clean_close: true`) and `probe.timeline.json` records `can_log`.
3. Keep `probe.timeline.json` and its sibling `probe.timeline.canlog` together as a pair.
4. Switch to `vehicle-sil-debug` to run zero-gRPC offline commands (`tools/current/bin/vehicle-sil-control timeline summary|window|events|can|j1939|export|diff probe.timeline.json --json`).

## 6. Boundary rules and pitfalls

- **`SimTime` on `Control` / `c.sim` / `c.low` vs `*_ms: int` on `Launch` / `Serve`**: Every virtual-time or duration argument on `Control` / `c.sim` / `c.low` (`at`, `step`, `until`, `duration`, `max_duration`) requires a `SimTime` (`ms(x)`, `s(x)`, `ns(x)`, `SimTime.from_ms/from_s/from_ns`; read `.ns`, `.ms`, `.s`) and rejects bare `int` with `TypeError`. `TimeState` (`c.sim.time()`, `snap.time`) also exposes read-only `.ns`, `.ms`, and `.s` properties delegating to `.now`, so `snap.time.ms` and `snap.time.now.ms` return the same value. Conversely, all `*_ms` arguments on `Launch`, `Serve`, and `Serve.start` (`stop_at_ms`, `late_tolerance_ms`, `record_after_fail_ms`, `timeout_ms`, `describe_timeout_ms`, `participant_start_timeout_ms`, `participant_stop_timeout_ms`, `events_stall_ms`) take integer milliseconds (`int`, matching the JSON wire format) and reject `SimTime` with `TypeError` (pass `stop_at_ms=2000`, not `stop_at_ms=ms(2000)`).
- **Normal `c.write()` vs `c.low.submit_write()` time boundaries**:
  - While paused after step 0 at `P`, `c.write(updates=..., step=...)` / `until=...` automatically schedules `at = P + ns(1)` with `late="reject"` and verifies that every target applied in `(P, T]` (and at its exact first reachable cycle when period is known). Only initial hold (`holding=True, now=0`) omits `at` (`apply_next`, applies at `0 ms`, allows `until=ms(0)`).
  - Calling `c.write(updates=...)` without `step`/`until` checks `GetTime` for an actively running simulation and refuses with `WriteError(stage="preflight", outcome="not-sent")` (0 Writes, no time change) if paused or in initial hold.
  - With `c.low.submit_write(data, at=..., late="reject")`, never pass `at=P` after step 0 (pass `at=P + ns(1)` or `late="apply_next"`), and never call `c.low.wait(seq, until="done")` while paused without advancing time first—verify `c.low.wait(seq, until="queued")` (targets and status), advance with `c.sim.step()` / `c.sim.run_until()`, then call `c.low.wait(seq, until="done")`.
- **Own stop vs passive wait vs pause reservation**:
  - `c.sim.step(dur)`, `c.sim.run_until(at)`, and `c.sim.pause()` already wait for and verify their own real stop (`time_epoch + 1`). Never call `c.low.wait_paused()` after them.
  - `c.low.wait_paused(timeout=...)` is passive observation only (1 `WaitPaused` RPC, 0 mutating RPCs). It returns immediately if already paused or in initial hold—when waiting for an external stdin/GUI command, confirm that command was accepted first so you do not pick up the initial hold at 0. Never replace a passive wait with `c.sim.pause()`.
  - `c.low.pause(at=T)` schedules a reservation without waiting or auto-resuming (`c.sim.step()` refuses while a future `pause_target` reservation is active—clear with `c.sim.pause()` or advance explicitly with `c.sim.run_until()`).
- **Run pinning**: Every `Control` (whether `launch.control()`, `run.control()`, `Control.for_current_run(addr)`, `Control(addr, run=...)`, or `Control(addr)`) pins a non-empty `PingReply.run` in a single initial `Ping` on the same channel and never silently re-selects a replacement Run (`run-changed`). Against `Serve` or across separate CLI commands, use `run.control()` or `--run <id>`. On `WriteError`, inspect `err.stage`, `err.outcome`, `err.seq`, and `err.operation` rather than blindly retrying; use `c.low.operation(err.seq)` on the same Run if `err.seq` is known.
- **Writes during `--scenario` or `run_scenario`**: Live writes fail with `scenario-running` while a static or dynamic scenario is active, until static `--after-scenario pause` handover (`handed_over: true`) or dynamic `scenario_result` completion (`state.scenario == false`).
- **Determinism comparisons**: `builtin=False` / `--no-builtin` drops all built-in variables (including deterministic `ecu.connected`, `peer.steps`, `j1939.*`). To compare runs for determinism, keep `builtin=True` and exclude only the two wall-clock metrics `peer.speed` and `peer.app_time_max_us`.
- **Manual-run timelines require a recording selector**: Passing `timeline=...` without `scenario=...` fails with a usage error unless at least one of `record`, `record_events=True`, or `record_can=True` is set.
- **External bridges (`--connect` / `--connect-virtual` / `role: bridge`)**. Under the default `realtime` policy, `pause`, `step`, and `run_until` fail with `outside-real-time`. Either policy accepts runtime speed changes, including `max` (Python `set_speed(None)`). Omitting speed under `realtime` selects 1x. The connected devices keep running on wall-clock time, so check their timing and bandwidth before changing speed.
- **Mid-run individual peer control (`StartPeer` / `StopPeer`)**: For starting or stopping individual ECUs mid-run (`c.start_peer()`, `c.stop_peer()`, `PeerHandle`, `initial_inputs`) and late-join peer rules, see `docs/control-api.md`.
- **CAN & J1939 query matching and pagination (`c.query_can_frames` / `c.query_can_j1939_messages` / `tl.can_*`)**: Distinguish `can --pgn` / `can --pgn-prefix` (raw 29-bit wire headers such as TP.CM `0xEC00` / TP.DT `0xEB00`; `can` also accepts `--id-prefix` for 3-rule Raw CAN ID hex prefix matching) from `j1939 --pgn` / `j1939 --pgn-prefix` (reconstructed original payload PGN, repeatable `--pgn`, `--sa`, `--da`, `--transport`, `--status`). Never treat an empty `items == []` page as "no matches" when `scan_limited == True` (`has_more == True`, `cursor_seq != None`)—continue paging with `after_seq=page["cursor_seq"]` for raw frames, or composite `after_at_ns=page["cursor_at_ns"], after_seq=page["cursor_seq"]` for J1939 messages (or `before_*` for `backward`). Distinguish `requested_evicted` (loss in the requested range) from `retention["dropped_frames"]` (recording-wide eviction count), inspect `evicted` / `partial_frames_evicted` on `j1939 --detail`, and cross-check `faults[]`, receiver `events[]`, and ECU variables before concluding a frame was processed by the receiving ECU.
