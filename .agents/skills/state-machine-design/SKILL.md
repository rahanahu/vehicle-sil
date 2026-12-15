---
name: state-machine-design
description: Check a change to state, cache validity, command correlation, ownership, asynchronous dispatch or reentrant cleanup. Use for design, regression selection or an assigned challenge. Skip routine edits that leave these behaviors unchanged.
---

# Check one stateful decision

Use the existing assignment and verification process. This skill starts no review or delegation. A Coordinator chooses scope and disposition from worker evidence. Workers run the investigation and tests. An assigned Challenger derives expectations independently.

1. State the observable promise and the owner. Include dispatch target and count, result, release and required diagnostics.
2. Pick the smallest useful check. A local decision needs an example. For a merge, compare two histories under a common continuation. For reentry, inject an interruption inside registration. For an uncertain transport boundary, replay the real caller with a fake transport.
3. Follow one step beyond the transition. Include a legitimate operation that must still work. If coverage is uncertain, remove a guard or redirect a successor in an isolated experiment.
4. Return a short trace, observed and expected effects, evidence scope and any unresolved assumption. Reuse an existing test if it already observes that boundary.

Read only what is needed.

- [Risk levels and examples](../../../docs/internals/state-machine-design.md)
- [Worksheet, execution and limits](references/checks.md)
- [Optional standard-library helper](scripts/statecheck.py)
