# AGENTS.md

Instructions for developers and AI agents working on `vehicle-sil`.

## What to protect

Ordinary changes to tracked files (design, edits, refactors, verification, PR) need no separate approval—proceed end-to-end unless a step hits an item below or a genuine product ambiguity.

Ask the owner first (or stop) before any step that would:
- discard or overwrite someone else's work (uncommitted changes, another worktree, an unmerged branch);
- delete or overwrite untracked local data (`.local/`, backups, VM images);
- rewrite pushed history, force-push a shared branch, push to `main` without a PR, publish tags/releases, or open upstream issues/PRs.

## Documentation split

- Put settled specifications and public contracts in `docs/` (concise, self-contained without local notes; see `docs/code-map.md` for area maps).
- Put research, deliberation, plans, reviews, and experiment logs in `.local/` (never committed; edit shared files with `tools/knowledge/shared_edit.py` per `tools/knowledge/README.md`).

## Architecture and PR boundaries

- **Design and execute vertically end-to-end, not by language/layer**: trace the full contract from upstream C++ through Python/protocol to UI as one vertical slice before editing, and slice PRs (or worker ownership) by responsibility and contract rather than C++ vs Python vs TypeScript silos.
- **Establish truth upstream instead of guessing downstream**: have the owning layer publish authoritative state rather than adding downstream heuristics, polling, or shadow state machines.
- **Reuse existing C++ implementations for heavy data work**: keep heavy CAN-log analytics, scanning, and diffs in C++, leaving Python/GUI server to API translation, orchestration, and transport while keeping bare-Python startup paths free of eager heavy dependencies.
- **Fix view bugs on existing state boundaries**: extend `gui/client` and Angular UI directly on existing models (`Front`, `WriteBlock`, `@vehicle-sil/gui-client`) rather than inventing shadow view-controller abstractions.

## Non-obvious domain pitfalls

- **Stdlib-only offline Python**: `scripts/` and offline `vehicle_sil_control` APIs (`SimTime`, `check_config`, `Launch`, `Serve`, `Timeline`, `diff_timelines`, `can_log`, `timeline` CLI) must remain Python 3.11+ stdlib-only (`python -S` safe, zero gRPC imports at import time).
- **`rerun_args` flag placement**: When a config filename starts with `-`, `rerun_args` ends with `["--", "<config>"]`. Insert extra flags (`--timeline`, `--record`, `--record-events`, `--record-can`, `--record-after-fail-ms`) immediately after `"run"` (before `"--"`), never at the end.
- **Determinism comparisons**: Keep built-in variables (`ecu.connected`, `peer.steps`, `j1939.*`) and exclude only wall-clock metrics via `vehicle_sil_control.timeline.is_wall_clock_variable()` (`<Participant>.peer.speed`, `<Participant>.peer.app_time_max_us`).
- **Virtual-time write boundary**: After step 0 while paused at `P`, schedule writes at `P + ns(1)` (or `late="apply_next"`), not `at=P`. Never read raw `*.timeline.json` in full; use `python -S -m vehicle_sil_control timeline`.
- **Timing-sensitive tests**: Wait for `scripts/busy_machine.py` idle before browser/subprocess GUI tests; use `VEHICLE_SIL_TEST_TIMEOUT_SCALE` on loaded hosts.

## Verification and scripts

Run `--help` on any script in `scripts/` for usage:
- `scripts/verify.py`, `scripts/verify-python.py`, `scripts/verify-gui.py`, `scripts/verify-web.py`
- `scripts/check-docs.py`, `scripts/check-commits.py`, `scripts/check-repo-rules.py`
- **PR CI watching**: Use `python3 scripts/watch-prs.py <PR>` as a background command (do not use `gh pr checks --watch`, which spams output and exhausts GitHub API quota).
