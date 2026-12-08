---
trigger: model_decision
description: "Apply when starting or coordinating a Swarm (/swarm) for default worker models and operating rules."
---

# Swarm models and operating rules

Unless the user specifies otherwise, set `model` explicitly in `swarm{action:"add"}`:

- **Single-layer / Bounded Implementation, CLI/UI/SDK Extensions, Tests & Docs**: `gemini-4-hydrogen-high` — default when the contract, scope, and acceptance checks are already clear and the change stays within one layer or an established pattern (CLI flags, SDK helpers, UI/i18n tweaks, config/schema checks, tests, and EN/JA docs/skills). The worker implements and verifies the change.
- **Design, Cross-layer Contracts, Parsers/State Machines & Challenger**: `gemini-4-neon-high` — for work starting from design or unresolved contract choices, changes spanning layer boundaries or subtle state/input invariants (parsers, wire/ABI/REST contracts, `Front` / controller state machines), root-cause traces, independent `challenger` / review passes, or when `hydrogen-high` gets stuck.
- **High-risk / Complex Core**: `gemini-4-carbon-high` — only when truly needed (e.g., subtle C++ concurrency, object lifetime/shutdown ordering, tricky protocol invariants, or when `neon-high` gets stuck).

## Rules
- Keep `gemini-4-carbon-high` to at most **1 concurrent worker** unless the user asks for more, and isolate its scope to the high-risk core fix—do not bundle routine SDK wrappers, UI tweaks, schema updates, or docs into a `carbon-high` worker.
- Slice implementation workers to one coherent vertical contract or layer rather than bundling 3+ loosely coupled deliverables into a single multi-hundred-turn worker.
- Escalate `hydrogen-high` to `neon-high` if the task drags on, gets stuck, or reveals an unresolved design decision or a need to expand the agreed scope. Escalate `neon-high` to `neon-xhigh` (localized hard bug) or `carbon-high` (broad/high-risk) via `swarm{action:"model"}` early; if the worker already carries a large context, spawn a fresh worker with a concise handoff for remaining independent scope instead of escalating in place.
- Never assign two workers to edit the same file concurrently.
- Keep progress in `swarm_pane` (`plan.json`). Do not start a `monitor` or `narrator` worker.
- Use `@name` only when the named worker should wake up for an action. In summaries, quotations, or code spans, write the name without `@` unless you intend to wake that worker.
- For PR CI, run `python3 scripts/watch-prs.py <PR>` as a background command with a completion notification. Do not use `gh pr checks --watch` (it spams output and exhausts GitHub API quota) and do not chain `schedule` timers to poll CI. If the task requires a non-required job such as `linux (linux-clang-tsan)`, explicitly verify its result for the current PR head as described in [the risk-based verification guide](../../docs/code-map-testing.md#choose-the-verification-by-risk).
