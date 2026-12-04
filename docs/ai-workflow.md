# Working with AI coding agents

[日本語](ja/ai-workflow.md)

This guide explains how to use AI coding agents with `vehicle-sil` to author configurations and scenarios, diagnose failed runs without flooding context, and drive simulations iteratively from Python or the CLI. All workflows rely on deterministic virtual time, structured `--json` outputs, and offline timeline analysis.

## Official user-facing skills

`vehicle-sil` ships three model- and tool-neutral agent skills for ECU development, integration, and testing:

| Skill | File | Purpose |
|---|---|---|
| `vehicle-sil-scenarios` | [SKILL.md](../.agents/skills/vehicle-sil-scenarios/SKILL.md) | Discover ECU and built-in variables with `check --json` / `check_config()`, author `simulation.yaml` and YAML scenarios (including `faults:` and `ecu.bus.<net>.*`), and run `run --json` / `test --json`. |
| `vehicle-sil-debug` | [SKILL.md](../.agents/skills/vehicle-sil-debug/SKILL.md) | Triage failures from `failure`, `end_detail`, and `rerun_args`, record targeted `--timeline` + `.canlog` traces, and drill down with `python -S -m vehicle_sil_control timeline`. |
| `vehicle-sil-probe` | [SKILL.md](../.agents/skills/vehicle-sil-probe/SKILL.md) | Drive simulations interactively via Python (`Launch`/`Serve`, `Control`, `SimTime`, `write_and_apply`, `step_until`, `snapshot(..., settle=True)`, `run_scenario`, `Timeline`) or the `--json` Control CLI. |

### Installing skills in a project

What each distribution includes:

- **Project template (`vehicle-sil-template-<version>.zip`)**: Already includes the three official skills as real files under `.agents/skills/vehicle-sil-*` and matching JSON Schemas under `schema/`. Agents that read `.agents/skills/` (such as Codex, Copilot, and Gemini CLI) discover them automatically.
- **Prebuilt tools archive (`vehicle-sil-tools-<version>-<platform>`)**: Includes the same three skills under `skills/vehicle-sil-*` and JSON Schemas under `schema/`. Copy `skills/vehicle-sil-*` into your existing project's `.agents/skills/` directory.
- **Claude Code**: Link each skill directory under `.claude/skills/` instead of keeping a separate copy:

```sh
mkdir -p .claude/skills
for s in vehicle-sil-scenarios vehicle-sil-debug vehicle-sil-probe; do
  ln -s "../../.agents/skills/$s" ".claude/skills/$s"
done
```

### Updating skills in an existing project

When you upgrade an existing project and re-run `python3 get_tools.py`, `get_tools.py` unpacks the new tools archive into `tools/vehicle-sil-tools-<version>-<platform>/` (including updated `skills/vehicle-sil-*`) and overwrites matching `schema/*.json` files, **but leaves `.agents/skills/` and `.claude/skills/` untouched** so local edits and links are never silently overwritten.

Review any local modifications first, then sync the official skills from the newly unpacked tools directory:

```sh
T="tools/vehicle-sil-tools-<version>-<platform>"
for s in vehicle-sil-scenarios vehicle-sil-debug vehicle-sil-probe; do
  diff -ru ".agents/skills/$s" "$T/skills/$s" || true
done
mkdir -p .agents/skills
for s in vehicle-sil-scenarios vehicle-sil-debug vehicle-sil-probe; do
  rm -rf ".agents/skills/$s" && cp -R "$T/skills/$s" ".agents/skills/$s"
done
```

Any `.claude/skills/<name>` symlinks pointing to `../../.agents/skills/<name>` follow the updated files automatically (re-run the `ln -s` loop above if links are missing), and custom skills with other names in `.agents/skills/` remain untouched.

## Choosing an execution surface

| Task | Recommended surface | Notes |
|---|---|---|
| Regression tests, CI suites, variant/case matrices | YAML scenarios (`vehicle_sil_launch run --scenario`, `test`) | Checked statically against ECU `--describe`, deterministic, records `--timeline`. |
| Quick live inspection or manual writes | Control CLI (`python -m vehicle_sil_control ... --json`) | Fast one-shot `peers`, `show`, `snapshot`, `set`, `operation`, `step`, `run-until`. |
| Adaptive loops, sweeps, or multi-step experiments | Python SDK (`Launch` / `Serve` + `Control`) | Programmatic control with `SimTime`, `write_and_apply`, `step_until`, `run_scenario`, and `Timeline`. |

## Discovering schemas and validating scenarios

Before authoring or modifying a scenario, query the target ECUs rather than guessing variable names, types, ranges, or enum items.

```sh
vehicle_sil_launch check simulation.yaml --json
vehicle_sil_launch check simulation.yaml --scenario scenarios/throttle_step.yaml --json
vehicle_sil_launch run simulation.yaml --scenario scenarios/throttle_step.yaml --speed max --timeout-ms 30000 --json
vehicle_sil_launch test simulation.yaml scenarios/ --timeout-ms 30000 --json
```

From Python (standard library only, `python -S` safe), `check_config()` wraps `vehicle_sil_launch check --json` and returns a `CheckResult` (`.ok`, `.result`, `.findings`, `.participants`, `.networks`, `.scenario`, `.raw`, and `.variables(participant=None, writable=None, include_builtin=False)`):

```python
from vehicle_sil_control import check_config

res = check_config("vehicle_sil_launch", "simulation.yaml")
assert res.ok, res.findings
writable = res.variables(writable=True, include_builtin=False)
bus_vars = [v for v in res.variables(include_builtin=True) if v.get("builtin")]
```

Pass `include_builtin=True` to discover built-in bus-control variables (`ecu.connected`, `ecu.bus.<net>.{connected,tx,rx}`). Use top-level `faults:` for fixed virtual-time CAN cuts declared before run start (`simulation.yaml`, static scenarios, or run requests; rejected in dynamic `run_scenario`), and `ecu.bus.<net>.{rx,tx,connected}` for conditional or mid-run cuts on CAN, LIN, or Ethernet (see [simulation-run.md](simulation-run.md#choosing-between-bus-level-faults-and-ecu-side-gates)). For full `check` finding codes and scenario syntax, see [simulation-check.md](simulation-check.md) and [scenario.md](scenario.md).

## Low-context failure debugging

Do not read raw `*.timeline.json` or binary `*.canlog` files in full—timeline JSON can hold tens of thousands of samples. Follow a three-stage workflow instead.

### 1. Triage from JSON output

Inspect the structured output of `run --json` or `test --json` first (see [simulation-run.md](simulation-run.md#json-run---json)):

- **`scenario.steps[].failure`**: Present on failed scenario steps even without `--timeline`. Contains `at_ms`, `code`, `conditions[]` (`variable`, `expected`, `actual`, `sample_ms`, optional `compared`), and `writes[]` (`variable`, `at_ms`, `value`, `applied`, `reason`).
- **`end_detail`**: Present only on abnormal termination (`failed_participant`, `failure_reason`, `timed_out`, `timeout_ms`; `timeout_ms` is non-null only when `timed_out` is `true`).
- **`runs[].rerun_args` and `runs[].rerun_command`** (`test --json`): Present on failed runs to reproduce the exact single case.

### 2. Targeted timeline recording

If `failure` and `end_detail` are not enough, re-run only the failing case with `--timeline` (plus `--record-events`, `--record-can`, `--record <P.var>`, or `--record-after-fail-ms` as needed).

When building a command from `rerun_args`, insert extra flags **immediately after `"run"`** (or before `"--"`) rather than appending them at the end, because a configuration filename starting with `-` places `["--", "<config>"]` at the end of `rerun_args`:

```sh
vehicle_sil_launch run --timeline fail.timeline.json --record-events --record-can \
  simulation.yaml --scenario scenarios/throttle_step.yaml --speed max --json
```

When `--record-can` is passed with `--timeline fail.timeline.json`, the launcher writes **both** `fail.timeline.json` (which records the `can_log` sidecar contract — including `bytes` and `sha256` — alongside a capped inline `can_frames[]` preview of up to `10,000` frames/network, `20,000` total) and a sibling binary ring log `fail.timeline.canlog` (default `64 MiB`, adjustable with `--can-max-bytes`). Keep both files together when copying or comparing—when `timeline.json` declares `can_log`, offline tools verify the sibling `.canlog` against that contract and raise an error if it is missing, incomplete/corrupted, or mismatched (runs without `--record-can` omit `can_log` and ignore any pre-existing sibling `.canlog`).

### 3. Progressive offline analysis and diff

All `timeline` subcommands use only the Python standard library (`python -S` safe, no gRPC packages required). Set `PYTHONPATH=<tools>/python` (or `PYTHONPATH=python` in a repository checkout):

```sh
python -S -m vehicle_sil_control timeline summary fail.timeline.json --json
python -S -m vehicle_sil_control timeline window fail.timeline.json --around-failure --before-ms 200 --after-ms 100 --json
python -S -m vehicle_sil_control timeline stats fail.timeline.json --participant Engine --json
python -S -m vehicle_sil_control timeline events fail.timeline.json --level warning --json
python -S -m vehicle_sil_control timeline can fail.timeline.json --summary --json
python -S -m vehicle_sil_control timeline can fail.timeline.json --network J1939_CAN --pgn 0xFF10 --from-ms 150 --to-ms 350 --json
python -S -m vehicle_sil_control timeline diff fail.timeline.json fixed.timeline.json --json
```

Always check `timeline can ... --summary --json` first to verify `retention.available`, `oldest_ms..latest_ms`, and `dropped_frames`, and distinguish "not recorded / outside retention window (`requested_evicted`, `scan_limited`)" from "within retention window with no matching frame" and "frame observed on bus, target ECU reception unconfirmed" (check `faults[]` and target ECU state). In `timeline diff`, inspect `can.requested_evicted_before`, `can.requested_evicted_after`, `can.scan_limited`, `can.source_before`/`can.source_after`, and `limits.dropped` gaps so uncomparable intervals are not mistaken for behavioral differences.

The same operations are available from Python via `with Timeline.load(path) as tl:`, `Timeline.from_dict(data)`, `diff_timelines(before, after, ...)`, and `decode_j1939_id(can_id)` (raising `TimelineError` on malformed inputs).

## Interactive probing (Code Mode and CLI)

`Launch`, `Serve`, `RunHandle`, `SimTime`, `check_config`, `Timeline`, and `diff_timelines` require only the Python 3.11+ standard library (`python -S`). Live gRPC control (`Control`, `launch.control()`, `run.control()`, and live CLI subcommands) loads `grpcio` and `protobuf` lazily (`<tools>/python/requirements-control.txt`).

### Python SDK (Code Mode)

```python
from vehicle_sil_control import Launch, ms, ns, s

with Launch(
    "vehicle_sil_launch",
    "simulation.yaml",
    start_paused=True,
    stop_at_ms=2000,
    timeline="probe.timeline.json",
    record=("Engine.engine.speed", "Dashboard.dashboard.engine_speed"),
) as launch:
    with launch.control() as c:
        c.sim.wait_paused()
        c.write_and_apply({"Engine": {"engine.throttle": 50.0}}, at=ms(0), step=ms(10))
        res = c.step_until(
            lambda snap: snap.values["Engine"].values["engine.speed"] >= 1700,
            step=ms(10),
            max_duration=ms(600),
            peers=("Engine", "Dashboard"),
            collect=True,
        )
        assert res.matched and res.samples
        t = c.sim.run_until_and_wait(s(1))
        snap = c.snapshot(["Engine", "Dashboard"], builtin=False, settle=True, timeout=5.0)
        assert snap.consistent and snap.settled
        c.write_and_apply({"Engine": {"engine.throttle": 0.0}}, at=t.now + ns(1), step=ms(10))
        c.sim.step_and_wait(ms(200))
    launch.stop()
    launch.wait()
    with launch.timeline() as tl:
        print(tl.summary()["variables"])
```

For multi-run sweeps on one configuration, use `Serve(..., control=True)` with `with runner.start(...) as run:`, `run.control()`, and `with run.timeline() as tl:`. Use `c.snapshot(..., settle=True)` when judging a stop-time sample at `t.now`, remembering that `settle=True` waits only for connected virtual-time peers with a sample scheduled at `t.now` and returns immediately with an earlier sample timestamp if none is scheduled. To run scenarios on an existing Run without restarting ECUs, start with `allow_scenarios=True` and call `run_scenario(..., wait=True)` (stdlib-only); verdicts arrive in the returned `scenario_result` dict and `run_result["scenarios"]`, and are **not** written into `--timeline`.

### Live Control CLI

Every live subcommand accepts `--json` before or after the subcommand name:

```sh
export VEHICLE_SIL_CONTROL_SERVER=127.0.0.1:8510
python -m vehicle_sil_control peers --json
python -m vehicle_sil_control show Engine --no-builtin --var engine.throttle --var engine.speed --json
python -m vehicle_sil_control snapshot Engine Dashboard --no-builtin --json
python -m vehicle_sil_control snapshot Engine Dashboard --no-builtin --var engine.speed --json
# While paused: queue first, advance time, then check the seq returned by `set --json`
python -m vehicle_sil_control set Engine engine.throttle=50 --at-ms 100 --wait queued --json
python -m vehicle_sil_control run-until 500 --json
python -m vehicle_sil_control operation <seq> --json
# While running (not paused): --wait done waits until applied
# python -m vehicle_sil_control set Engine engine.throttle=50 --at-ms 600 --wait done --json
```

`set` exits with code 1 when `--wait` is `queued` or `done` and any target fails.

### Key virtual-time boundaries

- **`SimTime` vs `*_ms: int`**: Time and duration arguments on `Control` and `c.sim` require `SimTime` (`ms(x)`, `s(x)`, `ns(x)`, `SimTime.from_ms/from_s/from_ns`; properties `.ns`, `.ms`, `.s`), whereas `*_ms` parameters on `Launch` / `Serve` / `Serve.start` (`stop_at_ms`, `timeout_ms`, etc.) take integer milliseconds (`int`).
- **Schedule writes strictly after paused time**: Once paused at virtual time `P` after step 0, some peers have already executed their step at `P`. `write_and_apply()` forwards `at` unchanged (`step=...` advances time so waiting for `done` does not deadlock, it does not shift `at`), so pass `at=P + ns(1)` (or `late="apply_next"`) together with `write_and_apply(..., at=P + ns(1), step=...)` rather than `at=P`. Only the pre-start `--start-paused` hold accepts `at=ms(0)` before step 0.
- **Do not wait for `done` while paused**: A queued write is applied inside an ECU step. While paused, use `write_and_apply(..., step=...)`, or wait `until="queued"`, advance time, and then wait `until="done"`.
- **Bind `Control` to a single run**: Against `Serve`, obtain `Control` from `run.control()` (or pass `--run <id>` in the CLI) to avoid `run-required` / `run-changed` errors.
- **Manual-run timelines**: Passing `timeline=...` without `scenario=...` requires at least one of `record`, `record_events=True`, or `record_can=True`.

## See also

- [simulation-check.md](simulation-check.md) — `check --json` schema and finding codes
- [simulation-run.md](simulation-run.md) — `run --json`, `test --json`, `serve`, and `--request`
- [timeline.md](timeline.md) — `--timeline`, `--record`, `--record-events`, `--record-can`, `.canlog`, and timeline JSON format
- [scenario.md](scenario.md) — YAML scenario syntax, templates, variants, and cases
- [control-api.md](control-api.md) — gRPC Control API, Python SDK, and CLI reference
- [external-api.md](external-api.md) — External APIs, OpenAPI, and JSON Schemas
