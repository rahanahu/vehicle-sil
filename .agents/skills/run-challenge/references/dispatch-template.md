# Challenger dispatch

Fill this brief with concrete facts for the assigned attack surface. Omit unused
fields; when dispatching in `/swarm` (`swarm{action:"add"}`), start the brief with
`First read .github/agents/challenger.agent.md from the repository root and follow it.`
instead of pasting `challenger.agent.md` inline onto the shared board (prepend the
full text only in hosts without repository file access).

- **Subject:** repository/worktree path, exact commit (`git rev-parse HEAD`) and
  base revision (or saved diff/fingerprint for uncommitted work), and existing
  read-only build/virtualenv/node_modules paths available for immediate probing.
- **Source locations:** changed files, relevant callers/consumers, existing tests,
  and repository rules (`AGENTS.md`, relevant `docs/` pages).
- **Original requirements:** user- or consumer-observable behavior, invariants, and
  non-negotiable constraints. Distinguish these from the author's implementation
  claims.
- **Known regression (fix recheck only):** what failed previously, the verbatim
  reproducer (or line-anchored trace), the observable outcome required on the fixed
  commit, and the `old_sha..new_sha` + `base_sha..new_sha` revision range so caller
  and contract regressions on touched paths are also checked.
- **Attack surface & candidate claims:** one to three observable promises on this
  Challenger's assigned surface to try to break empirically (on a fix recheck, use
  this for any remaining promise or touched-path contract beyond the known
  regression). State what callers or users must observe and under what conditions —
  including what must still work when invalid input is rejected or a new option is
  left off. Do not frame the author's chosen internal mechanism as the expected
  answer, and leave specific probe inputs, schedules, and higher-impact angles
  within scope open to the Challenger.
- **Reviewer-owned checks & exclusions:** test suites (`verify-gui.py`,
  `verify-web.py`, `verify.py` targets), surfaces owned by the primary reviewer or
  a parallel Challenger, and (on a fresh fix-recheck Challenger) already-passed
  Round-1 probes on orthogonal surfaces completely untouched (directly or
  transitively) by `old_sha..new_sha` so work and ports/builds do not collide or
  repeat unrelated sweeps.
- **Isolation & resource hygiene:** target worktree and shared build dirs are
  strictly read-only; stage all probe scripts, bundles, mutants, and redirected
  tool caches (`pytest -o cache_dir=...`) inside `mktemp -d "${TMPDIR:-/tmp}/challenger_probe.XXXXXX"`
  (`chmod 700`), capture verbatim reproducers/outputs, and remove the temp dir
  before reporting (unless an isolated `share` worktree was explicitly assigned for
  C++/sanitizer builds).
- **Deliverable:** report following `.github/agents/challenger.agent.md` with an
  explicit **`APPROVE`**, **`REJECT`**, or **`INCOMPLETE`** verdict, verbatim
  empirical commands/outputs, separated Blocking findings vs Open contract decisions
  vs Non-blocking notes, and Unchallenged areas. No product edits or recursive
  delegation.
