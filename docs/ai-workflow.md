# Working with AI coding agents

[日本語](ja/ai-workflow.md)

This guide explains how to use AI coding agents with `vehicle-sil` to author configurations and scenarios, diagnose failed runs without flooding context, and drive simulations iteratively from Python or the CLI. All workflows rely on deterministic virtual time, structured `--json` outputs, and offline timeline analysis.

## Official user-facing skills

`vehicle-sil` ships five model- and tool-neutral agent skills for ECU development, integration, testing, and custom operator panels:

| Skill | File | Purpose |
|---|---|---|
| `vehicle-sil-scenarios` | [SKILL.md](../skills/vehicle-sil-scenarios/SKILL.md) | Discover ECU and built-in variables with `check --json` / `check_config()`, author `simulation.yaml` and YAML scenarios (including `expect_can`, `codecs`, `faults:`, and `ecu.bus.<net>.*`), and run `run --json` / `test --json`. |
| `vehicle-sil-debug` | [SKILL.md](../skills/vehicle-sil-debug/SKILL.md) | Triage failures from `failure`, `can_evidence`, `end_detail`, and `rerun_args`, record targeted `--timeline` + `.canlog` traces, and drill down with `python -S -m vehicle_sil_control timeline` (`summary`, `window`, `can`, `j1939`, `--codec`, `export`). |
| `vehicle-sil-probe` | [SKILL.md](../skills/vehicle-sil-probe/SKILL.md) | Drive simulations interactively via Python (`Launch`/`Serve`, `Control`, `SimTime`, `c.write(updates=..., step=...)`, `c.sim.*`, `c.low.*`, `sample`, `step_until`, `wait_until`, `snapshot(..., settle=True)`, `run_scenario`, `Timeline`, `CanCodecRegistry`) or the `--json` Control CLI (including live `can` and `j1939`). |
| `vehicle-sil-ecu` | [SKILL.md](../skills/vehicle-sil-ecu/SKILL.md) | Author C++20 ECUs against `vehicle_sil::Ecu` / `ecu_main()` across J1939, raw CAN, LIN, and raw Ethernet, using typed YAML Codec v1 messages, J1939 protocol parts, and `vehicle_sil_add_ecu()` / `vehicle_sil::j1939_parts`. |
| `vehicle-sil-gui` | [SKILL.md](../skills/vehicle-sil-gui/SKILL.md) | Build custom browser operator panels, screens, dashboard panels, and Node.js GUI client tools with `vehicle-sil-gui --web`, `<vsil-*>` elements, `@vehicle-sil/gui-client` (`Front`, `ManualInputs`, `stepAndRead`), and CSP-safe delivery. |

### Installing skills in a project

What each distribution includes:

- **Project template (`vehicle-sil-template-<version>.zip`)**: Already includes the five official skills as real files under `.agents/skills/vehicle-sil-*` and matching JSON Schemas under `schema/`. Agents that read `.agents/skills/` (such as Codex, Copilot, and Gemini CLI) discover them automatically.
- **Prebuilt tools archive (`vehicle-sil-tools-<version>-<platform>`)**: Includes the same five skills under `skills/vehicle-sil-*` and JSON Schemas under `schema/`. Copy `skills/vehicle-sil-*` into your existing project's `.agents/skills/` directory.
- **Repository source checkout**: The five user-facing skills live under `skills/vehicle-sil-*` (repository-root `.agents/skills/` holds internal skills for developing `vehicle-sil` itself). When running `python3 -S` offline helpers from a source checkout, set `PYTHONPATH=python`; for live gRPC on a read-only checkout, generate stubs with `uv run python -m vehicle_sil_control.generate --out <dir>` (setting `UV_PROJECT_ENVIRONMENT=<venv-dir>` if `.venv` is not already built) and set `VEHICLE_SIL_CONTROL_STUBS=<dir>`.
- **Claude Code**: Link each skill directory under `.claude/skills/` instead of keeping a separate copy:

```sh
mkdir -p .claude/skills
for s in vehicle-sil-scenarios vehicle-sil-debug vehicle-sil-probe vehicle-sil-ecu vehicle-sil-gui; do
  ln -s "../../.agents/skills/$s" ".claude/skills/$s"
done
```

### Updating skills in an existing project

When you upgrade an existing project and re-run `python3 get_tools.py`, `get_tools.py` unpacks the new tools archive into `tools/vehicle-sil-tools-<version>-<platform>/` (including updated `skills/vehicle-sil-*`), updates `tools/current` to point to it, and overwrites matching `schema/*.json` files, **but leaves `.agents/skills/` and `.claude/skills/` untouched** so local edits and links are never silently overwritten.

Review any local modifications first, then sync the official skills from the newly unpacked tools directory:

```sh
T="tools/current"
for s in vehicle-sil-scenarios vehicle-sil-debug vehicle-sil-probe vehicle-sil-ecu vehicle-sil-gui; do
  diff -ru ".agents/skills/$s" "$T/skills/$s" || true
done
mkdir -p .agents/skills
for s in vehicle-sil-scenarios vehicle-sil-debug vehicle-sil-probe vehicle-sil-ecu vehicle-sil-gui; do
  rm -rf ".agents/skills/$s" && cp -R "$T/skills/$s" ".agents/skills/$s"
done
```

On Windows PowerShell:

```powershell
$T = "tools\current"
New-Item -ItemType Directory -Force ".agents\skills" | Out-Null
foreach ($s in "vehicle-sil-scenarios", "vehicle-sil-debug", "vehicle-sil-probe", "vehicle-sil-ecu", "vehicle-sil-gui") {
  if (Test-Path ".agents\skills\$s") { Remove-Item -Recurse -Force ".agents\skills\$s" }
  Copy-Item -Recurse -Force "$T\skills\$s" ".agents\skills\$s"
}
```

Any `.claude/skills/<name>` symlinks pointing to `../../.agents/skills/<name>` follow the updated files automatically (re-run the `ln -s` loop above if links are missing), and custom skills with other names in `.agents/skills/` remain untouched.

## Choosing an execution surface

| Task | Recommended surface | Notes |
|---|---|---|
| Regression tests, CI suites, variant/case matrices | YAML scenarios (`vehicle_sil_launch run --scenario`, `test`) | Checked statically against ECU `--describe`, deterministic, records `--timeline`. |
| Quick live inspection or manual writes | Control CLI (`python -m vehicle_sil_control ... --json`) | Fast one-shot `peers`, `show`, `snapshot`, `set`, `operation`, `step`, `run-until`, plus live `can` / `j1939` (`--detail`, `--codec`). |
| Adaptive loops, sweeps, or multi-step experiments | Python SDK (`Launch` / `Serve` + `Control`) | Programmatic control with `SimTime`, `c.write(updates=..., step=...)`, `c.sim.*`, `c.low.*`, `sample`, `step_until`, `wait_until`, `run_scenario`, and `Timeline`. |

## Discovering schemas and validating scenarios

Before authoring or modifying a scenario, query the target ECUs rather than guessing variable names, types, ranges, or enum items.

```sh
vehicle_sil_launch check simulation.yaml --json
vehicle_sil_launch check simulation.yaml --scenario scenarios/throttle_step.yaml --json
vehicle_sil_launch run simulation.yaml --scenario scenarios/throttle_step.yaml --speed max --timeout-ms 30000 --json > run.json 2> run.stderr.log
vehicle_sil_launch test simulation.yaml scenarios/ --timeout-ms 30000 --json > test.json 2> test.stderr.log
python3 -S -c 'import json; d=json.load(open("test.json")); print({"result": d["result"], "passed": d["passed"], "failed": d["failed"], "skipped": d["skipped"], "failed_runs": [{"variant": r["variant"], "scenario": r["scenario"], "case": r.get("case"), "rerun_args": r.get("rerun_args")} for r in d["runs"] if r["result"] == "failed"]})'
```

Save structured JSON (`> run.json` / `> test.json`) and raw stderr logs (`2> run.stderr.log` / `2> test.stderr.log`) to separate files so the first summary passed to an AI agent contains only counts, failing cases, and `rerun_args` rather than full ECU stderr output.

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

Save stdout JSON and raw stderr to separate files (`> run.json 2> run.stderr.log` or `> test.json 2> test.stderr.log`). Pass only a compact summary (counts, failed cases, `failure`, `end_detail`, and `rerun_args`) to the AI agent first before reading any raw stderr log (see [simulation-run.md](simulation-run.md#json-run---json)):

- **`scenario.steps[].failure`**: Present on failed scenario steps even without `--timeline`. Contains `at_ms`, `code`, `conditions[]` (`variable`, `expected`, `actual`, `sample_ms`, optional `compared`), and `writes[]` (`variable`, `at_ms`, `value`, `applied`, `reason`).
- **`scenario.steps[].can_evidence`**: Present on decided `expect_can` steps (`passed` and `failed`) even without `--timeline` (on a failed `expect_can` step, `failure.conditions` is empty and CAN diagnostics live in `can_evidence` and `message`). Check `matched_count` (`0` = no target message arrived vs. `> 0` = target arrived but signal values did not match) and `signals[]`. When `--record-can` is enabled, jump straight to the deciding `.canlog` row using `first_seq` (`timeline j1939 <file> --detail <first_seq>`) or `seq` (`timeline can <file> --after-seq <seq-1> --limit 1`); see [CAN and J1939 assertions](scenario.md#can-and-j1939-assertions-codecs-expect_can) and [CAN and J1939 assertion evidence](timeline.md#can-and-j1939-assertion-evidence-stepscan_evidence).
- **`end_detail`**: Present only on abnormal termination (`failed_participant`, `failure_reason`, `timed_out`, `timeout_ms`; `timeout_ms` is non-null only when `timed_out` is `true`).
- **`runs[].rerun_args` and `runs[].rerun_command`** (`test --json`): Present on failed runs to reproduce the exact single case. Invoke `rerun_args` directly from machine callers (especially on Windows: `subprocess.run([launcher, *args], shell=False)`), preserving the original working directory for relative paths and writing replay outputs to a new directory; `rerun_command` is for POSIX shell display only (not Windows cmd/PowerShell copy-paste).

### 2. Targeted timeline recording

If `failure` and `end_detail` are not enough, re-run **only** the failing case with `--timeline` (plus `--record-events`, `--record-can`, `--record <P.var>`, or `--record-after-fail-ms` only for the signals you need), redirecting stdout JSON and stderr separately (`> rerun.json 2> rerun.stderr.log`) into a new output directory so original results and recordings are preserved.

`rerun_args` prefixes `./` only to relative config paths starting with `-` and places the config right after `"run"` (no trailing `["--", "<config>"]`), while keeping `--key=value` for `--`-prefixed option values. New reports allow appending extra flags at the end, and inserting them **immediately after `"run"`** stays compatible with legacy `["--", "<config>"]` reports as well (see [examples/launch_control/rerun_and_compare.py](../examples/launch_control/rerun_and_compare.py)):

```sh
vehicle_sil_launch run --timeline fail.timeline.json --record-events --record-can \
  --record Engine.engine.speed --record Dashboard.dashboard.engine_speed \
  simulation.yaml --scenario scenarios/throttle_step.yaml --speed max --json > rerun.json 2> rerun.stderr.log
```

When `--record-can` is passed with `--timeline fail.timeline.json`, the launcher writes **both** `fail.timeline.json` (which records the `can_log` sidecar contract — including `bytes` and `sha256` — alongside a capped inline `can_frames[]` preview of up to `10,000` frames/network, `20,000` total) and a sibling binary ring log `fail.timeline.canlog` (default `64 MiB`, adjustable with `--can-max-bytes`). **Always keep both files as a pair when moving, copying, or sharing them**: offline tools verify and read the sibling `.canlog` **only** when `timeline.json` declares `can_log`, raising an error if it is missing, incomplete/corrupted, or mismatched (runs without `--record-can` omit `can_log` and ignore any pre-existing sibling `.canlog`).

### 3. Progressive offline analysis and diff

All `timeline` subcommands require **no gRPC packages** (`python3 -S` works for JSON/inline timelines, binary `.canlog`, `timeline export`, and `--codec` with `.dbc` or canonical `.json`; `.yaml`/`.yml` codecs require PyYAML so drop `-S` — `-S` disables `site-packages` — and run `python3 -m vehicle_sil_control ...` or `uv run --no-project --with pyyaml python -m vehicle_sil_control ...`). Note the distinction between **no gRPC** and **no native library**: JSON-only and legacy inline timelines (where `can_log` is absent) run on the Python 3.11+ standard library alone with no native library, whereas reading binary `.canlog` files (or timelines declaring `can_log`) and `--codec` signal decoding lazily load `vehicle_sil_can_log_c` via `ctypes` — already bundled in prebuilt `tools` (`<tools>/python/vehicle_sil_control/_native/`); from a source checkout, build it standalone with `cmake -S libs/can_log -B build/can-log-c && cmake --build build/can-log-c` (see [control-api.md](control-api.md#python)). Set `PYTHONPATH=<tools>/python` (or `PYTHONPATH=python` in a repository checkout) and narrow waveforms by `--var` and failure window (`--limit` is **per signal**, `limit_per_series`) and CAN / J1939 queries by network, PGN, time window, and `--limit`:

```sh
python -S -m vehicle_sil_control timeline summary fail.timeline.json --json
python -S -m vehicle_sil_control timeline window fail.timeline.json --var Engine.engine.speed --var Dashboard.dashboard.engine_speed --around-failure --before-ms 200 --after-ms 100 --limit 50 --json
python -S -m vehicle_sil_control timeline stats fail.timeline.json --participant Engine --json
python -S -m vehicle_sil_control timeline events fail.timeline.json --level warning --json
python -S -m vehicle_sil_control timeline can fail.timeline.json --summary --json
python -S -m vehicle_sil_control timeline can fail.timeline.json --network J1939_CAN --pgn 0xFF10 --from-ms 150 --to-ms 350 --limit 50 --json
python -S -m vehicle_sil_control timeline j1939 fail.timeline.json --network J1939_CAN --pgn 0x1FF20 --from-ms 150 --to-ms 350 --codec vehicle.dbc --json
python -S -m vehicle_sil_control timeline j1939 fail.timeline.json --detail 3 --codec J1939_CAN=vehicle.dbc --json
python -S -m vehicle_sil_control timeline export fail.timeline.json --format asc -o fail.asc --network J1939_CAN --from-ms 150 --to-ms 350 --json
python -S -m vehicle_sil_control timeline diff fail.timeline.json fixed.timeline.json --json
```

Use `timeline j1939` (1 message = 1 row across single-frame, BAM, and RTS/CTS) to search by **reconstructed original payload PGN** (repeatable `--pgn`, `--pgn-prefix`, `--transport`, `--status`), and pass a row's canonical `first_seq` to `--detail <FIRST_SEQ>` for the full 1–1785 B payload and chronological constituent raw `frames[]` (`timeline can --pgn` filters raw 29-bit wire headers such as TP.CM `0xEC00` / TP.DT `0xEB00`). Both commands accept `--codec <NETWORK>=<FILE>` (`.dbc`, `.yaml`, `.yml`, `.json`; bare `<FILE>` when one `--network` is passed) and suppress physical values on incomplete/aborted TP transfers; see [Runtime signal decoding](j1939-codec.md#runtime-signal-decoding-yaml-dbc-python-sdk-and-gui-rest-api) and [CAN / J1939 and signal-decode capability matrix (4 data sources)](control-api.md#can--j1939-and-signal-decode-capability-matrix-4-data-sources).

Always check `timeline can ... --summary --json` first to verify `retention.available`, `oldest_ms..latest_ms`, and `dropped_frames`, and never mistake an empty CAN page (`items: []`) for "no matching frames":

- **Not yet scanned (`scan_limited == true`, `has_more == true`, `cursor_seq != null`)**: the chunk scan budget was reached before scanning the rest of the range. Even when `items` is empty, advance with `--after-seq <cursor_seq>` (`--before-seq <cursor_seq>` for `backward`) until `has_more == false`.
- **Requested range missing/evicted (`requested_evicted == true` or `retention.untimed_dropped > 0`)**: frames in the **requested query range** were evicted or untimed (`requested_evicted` checks the requested range, whereas `retention.dropped_frames` is the recording-wide eviction total across the whole run).
- **Scan complete, no matches**: `retention.available == true`, `requested_evicted == false`, `scan_limited == false`, `has_more == false`, `retention.untimed_dropped == 0`, `items == []`, and either `retention.dropped_frames == 0` (nothing evicted across the whole recording, including when `total_frames == 0` or the queried window precedes `oldest_ms` / follows `latest_ms`) or the target time lies within `[oldest_ms, latest_ms]`.
- **Observed on bus vs processed by target ECU**: `--record-can` taps the simulated bus passively, so seeing a frame on CAN does not prove the receiving ECU processed it—cross-check `faults[]`, receiver `events[]` (`timeline events`), and receiver ECU variables (`timeline window` / `stats`).
- **Filter matching & multiple PGNs**: GUI `/can` search supports hex prefix matching in addition to numeric match, whereas the CLI (`timeline can --id/--pgn/--sa/--da`) and SDK (`can_id`/`can_ids`, `pgn`/`pgns`, `sa`/`sas`, `da`/`das`) perform **exact numeric match** only. In `timeline can`, `--pgn` takes a single value; to filter multiple PGNs or page past empty scan-limited chunks programmatically (stdlib + bundled/built `vehicle_sil_can_log_c`, zero gRPC), use the Python SDK (`pgns=[...]`):

```python
from vehicle_sil_control import Timeline

with Timeline.load("fail.timeline.json") as tl:
    after_seq = None
    matches = []
    while True:
        page = tl.can_frames(
            network="J1939_CAN",
            pgns=[0xF004, 0xFF10],
            from_ms=150,
            to_ms=350,
            after_seq=after_seq,
            scan_limit_chunks=16,
            limit=50,
        )
        matches.extend(page["items"])
        if not page["has_more"] or page["cursor_seq"] is None or len(matches) >= 50:
            break
        after_seq = page["cursor_seq"]
    print(
        len(matches),
        page["requested_evicted"],
        page["scan_limited"],
        page["retention"]["dropped_frames"],
    )
```

In `timeline diff`, inspect `can.requested_evicted_before`, `can.requested_evicted_after`, `can.scan_limited`, `can.source_before`/`can.source_after`, and `limits.dropped` gaps so uncomparable intervals are not mistaken for behavioral differences.

The same operations are available from Python via `with Timeline.load(path) as tl:`, `Timeline.from_dict(data)`, `diff_timelines(before, after, ...)`, and `decode_j1939_id(can_id)` (raising `TimelineError` on malformed inputs).

## Interactive probing (Code Mode and CLI)

`Launch`, `Serve`, `RunHandle`, `SimTime`, `check_config`, `dbc_to_codec_json`, JSON-only/inline `Timeline`, and `diff_timelines` require only the Python 3.11+ standard library (`python -S`, zero gRPC and zero native library); binary `.canlog` and runtime codec operations (`CanLogReader`, `diff_can_logs()`, `export_can_log()`, `CanCodecRegistry`, or `Timeline` on timelines declaring `can_log`) additionally load `vehicle_sil_can_log_c` lazily (bundled in prebuilt `tools`; standalone build from source via `cmake -S libs/can_log -B build/can-log-c && cmake --build build/can-log-c`, with PyYAML imported lazily only for `.yaml`/`.yml` codecs). Live gRPC control (`Control`, `launch.control()`, `run.control()`, and live CLI subcommands including `can` and `j1939`) loads `grpcio` and `protobuf` lazily (`<tools>/python/requirements-control.txt`).

### Python SDK (Code Mode)

```python
from vehicle_sil_control import Launch, ms, s

with Launch(
    "vehicle_sil_launch",
    "simulation.yaml",
    start_paused=True,
    stop_at_ms=2000,
    timeline="probe.timeline.json",
    record=("Engine.engine.speed", "Dashboard.dashboard.engine_speed"),
) as launch:
    with launch.control() as c:
        op = c.write(updates={"Engine": {"engine.throttle": 50.0}}, step=ms(10))
        assert op.target("Engine").applied_at == ms(0)
        r = c.step_until(
            lambda snap: snap.values["Engine"].values["engine.speed"] >= 1700,
            peers=["Engine", "Dashboard"],
            step=ms(10),
            max_duration=ms(600),
            collect=True,
            timeout=5.0,
        )
        assert r.matched and r.samples
        reached_at = r.time
        speed = r.snapshot.values["Engine"].values["engine.speed"]
        t = c.sim.run_until(s(1))
        eng = c.sample("Engine", at=t.now, timeout=5.0)
        assert eng.time == s(1)
        op2 = c.write(updates={"Engine": {"engine.throttle": 0.0}}, step=ms(10))
        assert op2.target("Engine").applied_at == t.now + ms(10)
        c.sim.step(ms(200))
    launch.stop()
    launch.wait()
    with launch.timeline() as tl:
        print(tl.summary()["variables"])
```

For multi-run sweeps on one configuration, use `Serve(..., control=True)` with `with runner.start(...) as run:`, `run.control()`, and `with run.timeline() as tl:`—never catch `ServeError` (`reason="reap-unconfirmed"`) or unconfirmed cleanup and start the next case, and verify `runner.returncode == 0` after `Serve` exits before recording overall pass (see [examples/launch_control/continuous_cases.py](../examples/launch_control/continuous_cases.py)). When you need explicit write timestamps (`at=...`) or separate receipt inspection before advancing, use `c.low.submit_write(...)` and `c.low.wait(seq, until="queued"|"done")`. Use `c.sample(peer, at=...)` first to prove a physical sample at an exact stop (unlike `c.snapshot(..., settle=True)` or Timeline held values, it rejects older samples even when `settled=True` and avoids fragile `t % period == 0` checks; test optional `0 ms` timestamps with `is not None`), `c.step_until(..., peers=[...])` under sole time control when the test advances time, and `c.wait_until(peer, ..., after=...)` when another system moves time; both `step_until()` and `wait_until()` require predicates that return built-in Python `bool` (use `all(...)` for multiple conditions). To run scenarios on an existing Run without restarting ECUs, start with `allow_scenarios=True` and call `run_scenario(..., wait=True)` (stdlib-only); verdicts arrive in the returned `scenario_result` dict and `run_result["scenarios"]`, and are **not** written into `--timeline`.

### Live Control CLI

Every live subcommand accepts `--json` before or after the subcommand name:

```sh
export VEHICLE_SIL_CONTROL_SERVER=127.0.0.1:8510
export VEHICLE_SIL_CONTROL_RUN=<run_id>  # pass the same Run ID across follow-up `operation <seq>` calls
python -m vehicle_sil_control peers --json
python -m vehicle_sil_control show Engine --no-builtin --var engine.throttle --var engine.speed --json
python -m vehicle_sil_control snapshot Engine Dashboard --no-builtin --json
python -m vehicle_sil_control snapshot Engine Dashboard --no-builtin --var engine.speed --json
# While paused: queue first (`set` never advances time), advance time, then check the seq returned by `set --json`
python -m vehicle_sil_control set Engine engine.throttle=50 --at-ms 100 --wait queued --json
python -m vehicle_sil_control run-until 500 --json
python -m vehicle_sil_control operation <seq> --json
# While running (not paused): --wait done waits until applied
# python -m vehicle_sil_control set Engine engine.throttle=50 --at-ms 600 --wait done --json
# Live CAN / J1939 queries (requires --record-can --control):
python -m vehicle_sil_control can --summary --json
python -m vehicle_sil_control can --latest --network J1939_CAN --codec vehicle.dbc --json
python -m vehicle_sil_control j1939 --network J1939_CAN --pgn 0x1FF20 --codec vehicle.dbc --json
python -m vehicle_sil_control j1939 --detail 3 --codec J1939_CAN=vehicle.dbc --json
```

`set` never advances simulation time; it exits with code `2` on invalid input before connecting and code `1` when `--wait` is `queued` or `done` and any target fails, times out, or fails verification (preserving known `seq`, `run`, and per-target results). When `--control-credentials` is enabled, global `stop` requires an `admin` role token (`operator` tokens are rejected with `PERMISSION_DENIED`). Note that `peers --json` returns a top-level list keyed by `"participant"`, and `time --json` / `show --json` omit `"run"`.

### Key virtual-time boundaries

- **`SimTime` vs `*_ms: int`**: Time and duration arguments on `Control`, `c.sim`, and `c.low` require `SimTime` (`ms(x)`, `s(x)`, `ns(x)`, `SimTime.from_ms/from_s/from_ns`; properties `.ns`, `.ms`, `.s`), whereas `*_ms` parameters on `Launch` / `Serve` / `Serve.start` (`stop_at_ms`, `timeout_ms`, etc.) take integer milliseconds (`int`).
- **Normal `c.write()` vs low-level `c.low.submit_write()`**: While paused after step 0 at `P`, `c.write(updates=..., step=...)` / `until=...` automatically schedules `at=P + ns(1)` with `late="reject"` and verifies application and real stop (only initial hold applies at `0 ms` and allows `until=ms(0)`). Omitting `step`/`until` requires a free-running simulation (0 Writes if paused/holding). For explicit `at`/`late` via `c.low.submit_write()`, pass `at=P + ns(1)` (or `late="apply_next"`) after step 0 and never call `c.low.wait(seq, until="done")` while paused without advancing time first.
- **Own stops vs passive wait vs reservations**: `c.sim.step()`, `c.sim.run_until()`, and `c.sim.pause()` wait for their own verified real stop (do not stack `c.low.wait_paused()` after them). Use `c.low.wait_paused()` only to passively observe an external pause (confirm external command acceptance first), and `c.low.pause(at=...)` to schedule a reservation without auto-resuming.
- **Run pinning**: Every `Control` pins a non-empty `PingReply.run` in its single initial `Ping` on the same channel and refuses a Run swap (`run-changed`). Against `Serve` or across separate CLI invocations, use `run.control()` or `--run <id>`.
- **Manual-run timelines**: Passing `timeline=...` without `scenario=...` requires at least one of `record`, `record_events=True`, or `record_can=True`.

## See also

- [simulation-check.md](simulation-check.md) — `check --json` schema and finding codes
- [simulation-run.md](simulation-run.md) — `run --json`, `test --json`, `serve`, and `--request`
- [timeline.md](timeline.md) — `--timeline`, `--record`, `--record-events`, `--record-can`, `.canlog`, and timeline JSON format
- [scenario.md](scenario.md) — YAML scenario syntax, templates, variants, and cases
- [control-api.md](control-api.md) — gRPC Control API, Python SDK, CLI, `can_export`, and 4-source CAN/J1939 matrix
- [j1939-codec.md](j1939-codec.md) — J1939 YAML/DBC runtime signal decoding, CLI/GUI walkthrough, and `/api/can-codecs*`
- [external-api.md](external-api.md) — External APIs, OpenAPI, and JSON Schemas
