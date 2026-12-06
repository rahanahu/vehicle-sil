---
trigger: model_decision
description: "Apply when starting or coordinating a Swarm (/swarm) for default worker models and operating rules."
---

# Swarm models and operating rules

Unless the user specifies otherwise, set `model` explicitly in `swarm{action:"add"}`:

- **Simple / Docs / Short Lookup / Bounded Implementation**: `gemini-4-hydrogen-high` — for short-horizon tasks, including routine, low-risk implementation that follows an existing pattern, has a clear scope, and has concrete acceptance checks. The worker implements and verifies the change.
- **Default (Design / Other Implementation / Review / Deep Trace)**: `gemini-4-neon-high` — default for work outside the Hydrogen criteria, including deeper investigation, design decisions, and cross-component coordination.
- **High-risk / Complex**: `gemini-4-carbon-high` — only when truly needed (e.g., C++ concurrency, object lifetime, protocol boundaries, cross-repo consistency, or when `neon-high` gets stuck)

## Rules
- Keep `gemini-4-carbon-high` to at most **1 concurrent worker** unless the user asks for more.
- Escalate `hydrogen-high` to `neon-high` if the task drags on, gets stuck, or reveals an unresolved design decision or a need to expand the agreed scope. Escalate `neon-high` to `neon-xhigh` (localized hard bug) or `carbon-high` (broad/high-risk) via `swarm{action:"model"}`.
- Never assign two workers to edit the same file concurrently.
- Keep progress in `swarm_pane` (`plan.json`). Do not start a `monitor` or `narrator` worker.
- Use `@name` only when the named worker should wake up for an action. In summaries, quotations, or code spans, write the name without `@` unless you intend to wake that worker.
- For PR CI, run `python3 scripts/watch-prs.py <PR>` as a background command with a completion notification. Do not use `gh pr checks --watch` (it spams output and exhausts GitHub API quota) and do not chain `schedule` timers to poll CI. If the task requires a non-required job such as `linux (linux-clang-tsan)`, explicitly verify its result for the current PR head as described in [the risk-based verification guide](../../docs/code-map-testing.md#choose-the-verification-by-risk).
