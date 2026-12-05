# Working with AI coding agents

[日本語](ja/ai-workflow.md)

This guide explains how to use AI coding agents with `vehicle-sil` to author configurations and scenarios, diagnose failed runs without flooding context, and drive simulations iteratively from Python or the CLI. All workflows rely on deterministic virtual time, structured `--json` outputs, and offline timeline analysis.

## Official user-facing skills

`vehicle-sil` ships three model- and tool-neutral agent skills for ECU development, integration, and testing:

| Skill | File | Purpose |
|---|---|---|
| `vehicle-sil-scenarios` | [SKILL.md](../skills/vehicle-sil-scenarios/SKILL.md) | Discover ECU and built-in variables with `check --json` / `check_config()`, author `simulation.yaml` and YAML scenarios (including `faults:` and `ecu.bus.<net>.*`), and run `run --json` / `test --json`. |
| `vehicle-sil-debug` | [SKILL.md](../skills/vehicle-sil-debug/SKILL.md) | Triage failures from `failure`, `end_detail`, and `rerun_args`, record targeted `--timeline` + `.canlog` traces, and drill down with `python -S -m vehicle_sil_control timeline`. |
| `vehicle-sil-probe` | [SKILL.md](../skills/vehicle-sil-probe/SKILL.md) | Drive simulations interactively via Python (`Launch`/`Serve`, `Control`, `SimTime`, `write_and_apply`, `step_until`, `snapshot(..., settle=True)`, `run_scenario`, `Timeline`) or the `--json` Control CLI. |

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

Query the actual ECUs with `check --json` or `check_config()` instead of guessing variable names, types, ranges or enum items. See the [scenario skill](../skills/vehicle-sil-scenarios/SKILL.md) for the workflow and the [scenario reference](scenario.md) for syntax.

## Low-context failure debugging

Use the result JSON to narrow the failure time and signals, then rerun just the failed case. Do not pass a complete large timeline to the model. See the [debug skill](../skills/vehicle-sil-debug/SKILL.md) for executable examples and the [timeline reference](timeline.md) for the file and sidecar contracts.

## Interactive probing (Code Mode and CLI)

Use a run-bound `Control` to advance time or read and write signals. Distinguish the virtual stop time from each ECU's sample time. See the [probe skill](../skills/vehicle-sil-probe/SKILL.md) for the workflow and [Control API](control-api.md) for the contracts.

## See also

- [simulation-check.md](simulation-check.md) — `check --json` schema and finding codes
- [simulation-run.md](simulation-run.md) — `run --json`, `test --json`, `serve`, and `--request`
- [timeline.md](timeline.md) — `--timeline`, `--record`, `--record-events`, `--record-can`, `.canlog`, and timeline JSON format
- [scenario.md](scenario.md) — YAML scenario syntax, templates, variants, and cases
- [control-api.md](control-api.md) — gRPC Control API, Python SDK, and CLI reference
- [external-api.md](external-api.md) — External APIs, OpenAPI, and JSON Schemas
