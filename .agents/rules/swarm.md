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
- **Generational rotation & workspace safety**: `1 PR != 1 long-lived worker`, and `swarm{action:"kill"}` permanently deletes a `"share"` or `"branch"` worker's working copy (and killed names cannot be reused; keep all member names `<= 24` chars, e.g., `<slice>`, `<slice>-g2`, `chal-<slice>`, `chal-<slice>-r2`, and update `plan.json` when rotating). Never `kill` a worker with uncommitted changes or while a Challenger is probing its worktree/build directory. Before any rotation `kill`, the worker must commit to a named git branch (and `git push` in `"branch"` mode or once a PR is open) so the replacement `"share"` worker can `git checkout <branch>` (or, to preserve heavy C++ build directories across generations, create an external `git worktree` and run sequential `"inherit"` generations in it one at a time).
- **Briefing checkpoints & stall handoffs (workers do not auto-load `swarm.md`)**: Do not interrupt a `working` worker making monotonic forward progress through final verification, docs, and PR creation. Instead, include in each implementation worker's `brief`: (1) if it stalls (**3 consecutive failures on the same error, or whack-a-mole oscillation where fixes break previously passing checks across >3 cycles**), commit current work to its named branch and post `@coordinator [handoff]` with the blocker; and (2) when one branch must span 4+ distinct subsystems, commit and post `@coordinator [checkpoint]` midway so you can check telemetry (`ctx < 200,000` -> continue in place; `ctx >= 200,000` -> rotate to `<slice>-g2`).
- **Telemetry gate before waking `waiting` workers (`transcript.jsonl`)**: Record each worker's `conversation_id` from `swarm{action:"add"}`. Leave workers `waiting` after opening a PR or posting a Challenger `REJECT`; before sending follow-up fixes or a fix recheck to any `waiting` worker (or at a `[checkpoint]`), inspect its latest `PLANNER_RESPONSE` token telemetry once without busy-polling or dumping `"content"`:
  ```bash
  python3 - <CONVERSATION_ID> <<'PY'
  import datetime as d, json, os, pathlib as p, sys
  cid, roots = sys.argv[1], ([p.Path(e)] if (e := os.environ.get("ANTIGRAVITY_DATA_DIR")) else []) + sorted((p.Path.home() / ".gemini").glob("antigravity*"))
  cands = sorted({x.resolve(): x for r in roots for n in ("transcript.jsonl", "transcript_full.jsonl") if (x := r / "brain" / cid / ".system_generated/logs" / n).is_file()}.values(), key=lambda x: (x.name != "transcript.jsonl", -x.stat().st_mtime))
  f, rec = (cands[0] if cands else None), {}
  if f and (sz := f.stat().st_size) > 0:
      for win in (262144, 2097152, sz):
          with f.open("rb") as fp:
              pos = max(0, sz - win); fp.seek(pos); lines = fp.read().decode("utf-8", "replace").splitlines()
          for ln in reversed(lines[1:] if pos else lines):
              if "PLANNER_RESPONSE" not in ln: continue
              try: o = json.loads(ln)
              except ValueError: continue
              if isinstance(o, dict) and o.get("type") == "PLANNER_RESPONSE" and (o.get("input_tokens") is not None or o.get("cache_read_tokens") is not None):
                  rec = o; break
          if rec or win >= sz: break
  at, idle = rec.get("created_at") or "", None
  if isinstance(at, str) and at:
      try:
          ts = d.datetime.fromisoformat(at[:-1] + "+00:00" if at[-1:] in ("Z", "z") else at)
          idle = round((d.datetime.now(d.timezone.utc) - (ts if ts.tzinfo else ts.replace(tzinfo=d.timezone.utc))).total_seconds() / 60, 1)
      except ValueError: pass
  ctx = (int(rec.get("input_tokens") or 0) + int(rec.get("cache_read_tokens") or 0)) if rec else None
  print(json.dumps({"found": bool(f), "step": rec.get("step_index"), "ctx": ctx, "idle_min": idle}))
  PY
  ```
  **Reuse in place** when `state != "stopped"` (in `swarm{action:"status"}`) and `ctx is not None` and (`ctx < 120,000` or (`ctx < 250,000` and `idle_min is not None` and `idle_min < 10`)); if `ctx is None`, reuse only for quick `<10` min follow-ups. **Otherwise (`state == "stopped"`, `ctx >= 250,000`, or `idle_min >= 10` with `ctx >= 120,000`)**, ensure changes are committed (and no Challenger is probing that worktree), `swarm{action:"kill"}`, and spawn a fresh generation (`<slice>-g2` / `chal-<slice>-r2`). Scope fresh fix workers to the failing `#seq` reproducers / CI logs, and scope fresh fix-recheck Challengers to the prior `#seq` reproducers plus consumer contracts on `base_sha..new_sha` paths touched or transitively affected by `old_sha..new_sha` (excluding only already-passed Round-1 probes on completely untouched orthogonal surfaces). Always `kill` workers and Challengers once their PR reaches `APPROVE` and green CI.
- **Escalation & 2-round ping-pong cap**: Escalate early on stalls, unresolved design choices, or after **2 substantive fix rounds** fail Challenger (`REJECT`) or CI (ignoring trivial doc/commit-format lint fixes): move `hydrogen-high` -> `neon-high`, and `neon-high` -> `neon-xhigh` (localized hard bug, UI/SDK/docs scope, or when the single `carbon-high` slot is busy) or `carbon-high` (broad/high-risk core within the max-1 cap). Use `swarm{action:"model"}` in place only when context is still small and warm (`ctx < 150,000`, `idle_min < 10`); otherwise commit, `kill`, and spawn a fresh higher-tier generation with the consolidated defect history. If already on `carbon-high` (or `neon-xhigh` after rotation), allow at most one fresh clean-context design-reset generation before escalating the evidence and options to the user.
- Never assign two workers to edit the same file concurrently.
- Keep progress in `swarm_pane` (`plan.json`). Do not start a `monitor` or `narrator` worker.
- Use `@name` only when the named worker should wake up for an action. In summaries, quotations, or code spans, write the name without `@` unless you intend to wake that worker.
- For PR CI, run `python3 scripts/watch-prs.py <PR>` as a background command with a completion notification. Do not use `gh pr checks --watch` (it spams output and exhausts GitHub API quota) and do not chain `schedule` timers to poll CI. If the task requires a non-required job such as `linux (linux-clang-tsan)`, explicitly verify its result for the current PR head as described in [the risk-based verification guide](../../docs/code-map-testing.md#choose-the-verification-by-risk).
