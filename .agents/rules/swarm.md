---
trigger: model_decision
description: "Apply when starting or coordinating a Swarm (/swarm) for default worker models and operating rules."
---

# Swarm models and operating rules

Unless the user specifies otherwise, set `model` explicitly in `swarm{action:"add"}`:

- **Default (Specified Implementation / Bug Fixes / Tests / Docs / Lookups)**: `gemini-4-hydrogen-high` — default whenever the target contract, change scope, and acceptance checks are already established (including multi-file C++, Python, TypeScript/GUI, schema, test, and EN/JA doc slices). The worker implements and verifies the change.
- **Design / Deep Trace / Independent Review & Challenger**: `gemini-4-neon-high` — for open-ended root-cause investigation, unresolved design or cross-component contract decisions, independent `challenger` / adversarial review passes, or when `hydrogen-high` gets stuck.
- **High-risk / Complex Core**: `gemini-4-carbon-high` — only when truly needed (e.g., subtle C++ concurrency, object lifetime/shutdown ordering, tricky protocol invariants, or when `neon-high` gets stuck).

## Rules
- Keep `gemini-4-carbon-high` to at most **1 concurrent worker** unless the user asks for more, and isolate its scope to the high-risk core fix—do not bundle routine SDK wrappers, UI tweaks, schema updates, or docs into a `carbon-high` worker.
- Slice implementation workers to one coherent vertical contract or layer rather than bundling 3+ loosely coupled deliverables into a single multi-hundred-turn worker.
- Escalate `hydrogen-high` to `neon-high` if the task drags on, gets stuck, or reveals an unresolved design decision or a need to expand the agreed scope. Escalate `neon-high` to `neon-xhigh` (localized hard bug) or `carbon-high` (broad/high-risk) via `swarm{action:"model"}` early; if the worker already carries a large context, spawn a fresh worker with a concise handoff for remaining independent scope instead of escalating in place.
- Never assign two workers to edit the same file concurrently.
- Keep progress in `swarm_pane` (`plan.json`). Do not start a `monitor` or `narrator` worker.
- Use `@name` only when the named worker should wake up for an action. In summaries, quotations, or code spans, write the name without `@` unless you intend to wake that worker.
- For PR CI, run `python3 scripts/watch-prs.py <PR>` as a background command with a completion notification. Do not use `gh pr checks --watch` (it spams output and exhausts GitHub API quota) and do not chain `schedule` timers to poll CI. If the task requires a non-required job such as `linux (linux-clang-tsan)`, explicitly verify its result for the current PR head as described in [the risk-based verification guide](../../docs/code-map-testing.md#choose-the-verification-by-risk).
