# AGENTS.md

Instructions for developers and AI agents working on `vehicle-sil`.

## What to protect

Ask the owner first (or stop) before any step that would:
- discard or overwrite someone else's work (uncommitted changes, another worktree, an unmerged branch);
- delete or overwrite untracked local data (`.local/`, backups, VM images);
- rewrite pushed history, force-push a shared branch, push to `main` without a PR, publish tags/releases, or open upstream issues/PRs.

## Documentation split

- Put settled specifications and public contracts in `docs/` (concise, self-contained without local notes; see `docs/code-map.md` for area maps).
- For changes to GUI run targeting, write order, time command responses or step completion, consult the relevant [GUI operation contract](docs/internals/gui-contracts.md).
- Put research, deliberation, plans, reviews, and experiment logs in `.local/` (never committed; edit shared files with `tools/knowledge/shared_edit.py` per `tools/knowledge/README.md`).

## Architecture and PR boundaries

- **Build small and keep PRs reviewable**: choose the smallest design that meets the request and `docs/` constraints; reuse what exists before adding abstractions, and stop once the request and constraints are met. For multi-layer features, prefer **small, ordered dependent PRs** (e.g., core/data layer → C ABI/SDK → RPC/UI) instead of one multi-thousand-line PR, and split responsibilities rather than growing monolithic 1,000+ line source files.
- **Slice PRs by responsibility and contract, not by disjoint files**: each PR should ship one coherent vertical contract or ordered dependency step, never arbitrary file-only splits that distort system boundaries.
- **Establish truth upstream instead of guessing downstream**: have the owning layer publish authoritative state rather than adding downstream heuristics, polling, or shadow state machines.
- **Reuse existing C++ implementations for heavy data work**: keep heavy CAN-log analytics, scanning, and diffs in C++, leaving Python/GUI server to API translation, orchestration, and transport while keeping bare-Python startup paths free of eager heavy dependencies.
- **Fix view bugs on existing state boundaries**: extend `gui/client` and Angular UI directly on existing models (`Front`, `WriteBlock`, `@vehicle-sil/gui-client`) rather than inventing shadow view-controller abstractions.

## Independent challenge (Coordinator)

- If the host already runs its own built-in adversarial Challenger workflow (e.g., Antigravity `/teamwork`), use it unmodified and do not overlay `run-challenge`.
- Otherwise, for high-risk or cross-layer changes (concurrency, lifetime, parsers, ABI/wire/API contracts, quality gates), launch a fresh independent `challenger` (`.github/agents/challenger.agent.md`) per `run-challenge` (two parallel Challengers with disjoint attack surfaces when spanning distinct layers such as C++ and Python/GUI). Keep this under Coordinator ownership; skip routine/low-risk changes.

## Non-obvious domain pitfalls

- **Stdlib-only offline Python**: `scripts/` and offline `vehicle_sil_control` APIs (`SimTime`, `check_config`, `Launch`, `Serve`, `Timeline`, `diff_timelines`, `can_log`, `timeline` CLI) must remain Python 3.11+ stdlib-only (`python -S` safe, zero gRPC imports at import time).
- **`rerun_args`**: Relative `-`-prefixed configs get `./` right after `"run"` (no trailing `["--", "<config>"]`); `--`-prefixed values keep `--key=value`. Run via `shell=False` from the original cwd into a new output dir (`rerun_command` is POSIX display only). Insert extra flags after `"run"` to stay compatible with legacy reports.
- **Determinism comparisons**: Keep built-ins (`ecu.connected`, `peer.steps`, `j1939.*`); exclude only wall-clock metrics via `is_wall_clock_variable()` / TS `isWallClockVariable()` (`peer.speed`, `peer.app_time_max_us`; shared prefix rules, no trim, reject empty/whitespace-only/C0/DEL/surrogates/`-`/`SimulationController`). `timeline diff` exit `0` = completed, not PASS; verify both runs and required observations separately.
- **Virtual-time write boundary**: After step 0 while paused at `P`, schedule writes at `P + ns(1)` (or `late="apply_next"`), not `at=P`. Never read raw `*.timeline.json` in full; use `python -S -m vehicle_sil_control timeline`.
- **Timing-sensitive tests**: Wait for `scripts/busy_machine.py` idle before browser/subprocess GUI tests; use `VEHICLE_SIL_TEST_TIMEOUT_SCALE` on loaded hosts (see [Test development](docs/code-map-testing.md#ports-and-locks) and `.agents/rules/testing.md`).

## Verification and scripts

Run `--help` on any script in `scripts/` for usage:
- `scripts/verify.py`, `scripts/verify-python.py`, `scripts/verify-gui.py`, `scripts/verify-web.py`
- `scripts/check-docs.py`, `scripts/check-commits.py`, `scripts/check-repo-rules.py`
- **Risk-based verification and PR reporting**: choose checks by risk per [Choose the verification by risk](docs/code-map-testing.md#choose-the-verification-by-risk) (use `scripts/hotspots.py` on large/busy files when helpful). Keep PR descriptions concise for human reviewers reading Git alone (no `.local/` terms) and end task reports and PR descriptions with `Verified:` / `Not run:` lines.
- **PR CI watching**: Use `python3 scripts/watch-prs.py <PR>` as a background command (do not use `gh pr checks --watch`, which spams output and exhausts GitHub API quota).
- **Large local output**: Run verbose local non-interactive commands (builds, tests, simulations, E2E repros) via `scripts/run-logged.sh` and read only the needed parts of the saved log.
