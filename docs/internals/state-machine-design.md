# Designing and testing stateful behavior

Use this guide when a change alters what an operation remembers across callbacks, owners, or time. Start from the [verification by risk](../code-map-testing.md#choose-the-verification-by-risk) for the affected area. Reuse its tests and review process. A local synchronous change can stop at a unit test.

## Decide what must survive

Write down the decision and the externally meaningful effects. Include refusals, target, order and number of dispatches, known effects on failure, the next allowed action, resource release and required diagnostics. Keep transport entry separate from server acceptance and eventual application. Pick the point at which each fact becomes true.

For each fact identify one authority, its scope, who may write it, and what invalidates it. Account for operations that outlive a request or view. A caller going away need not end a submitted operation. An old completion may settle its own caller but must never clear a replacement's slot.

| Fact | Useful representation | Risk to test |
|---|---|---|
| Target at gesture entry | Captured instance and Run identity with a validity state | Reading the current selection at release can act on another Run |
| Dispatch, receipt and application | Evidence recorded at their respective boundaries | A timeout after posting cannot establish that nothing happened |
| Presentation | Derive from the authoritative condition at the same lifetime | A second writable flag can disagree after partial invalidation |
| Queue index or ready count | Keep only if useful under representative load, with a single updater | Compare with an independent slow scan after duplicate, removal and reset |
| Required failure detail | Preserve the first cause and known effects until delivery | Keeping only a final status can hide an accepted request |

A cache must have a rebuild rule. Update the authority and cache before notifying observers. Measure simultaneous pending work, fan-out, reads per update, retained memory and invalidation cost. Count storage transferred to another layer. If the two lifetimes differ, a similarly named field can carry independent information.

## Compare histories by continuing them

Choose two reachable histories that would look identical after the proposed change. Give them the same next input. If needed, follow it with an input that exposes which state was entered. A different required output justifies preserving a distinction. An identical output on a few paths is only evidence about those paths.

| Prefix one | Prefix two | Common continuation | Expected difference |
|---|---|---|---|
| Idle on B | Press on A, then switch to B | Click | A valid standalone action may run on B. The stale release must send nothing to B. |
| Last source released while ON is pending | Pointer released while a key is still held | Accept ON on the same valid binding | Only the first owes OFF now. Check before another release. |
| Waiting for acceptance | Accepted and waiting for an ECU cycle | Request a composite step | Enforce the admission contract without blocking the step needed for application. |
| No request posted | Posted with no acceptance evidence | Expire | Preserve uncertainty only in the latter case. |

If the proposed reduction survives, write the derivation and check every update path including expiry and teardown. For a finite deterministic model, relate the initial states, compare ordered outputs and observations, and require the successors to stay related for every input. Keep rejected inputs in the alphabet. Include the empty continuation. Recheck after changing what callers can observe.

Stop simplifying when the next removal requires reconstructing the past from the current view, coordinating another owner, hiding an owed effect, losing required diagnostics or imposing an unmeasured scan on a hot path. Prefer a named phase if it makes an obligation visible. Keep an additional fact when a distinguishing continuation requires it.

## Inspect the last external boundary

1. Capture the operation's subject at entry. Mark every suspension and every call into foreign code, including subscription, listener registration, getters, notifications and cleanup. Draw the last path to the real transport. A synchronous callback can invalidate a check even without an await.
2. Make ownership visible before reentry. Exercise close, abort and replacement from inside registration. If the operation already ended, avoid starting new work or arming a timer. Revalidate the target, required connection, permission, deadline and ownership after the last reentry point. Keep the path from that decision to dispatch free of further foreign calls.
3. Benign and adversarial cases must use the same observation point. Record the actual transport call even if its signal is already aborted. A rejected promise alone cannot establish zero dispatches. With accepted work, also observe its owner, final result, listener and timer balance and the next legitimate operation.
4. Split reconnect into offline, identified but unsynchronized, and synchronized. A connection epoch, a Run identity and an accepted time command answer different questions. Apply each operation's own permission rules. Do not block an explicitly authorized stop just because an unrelated operation requires a fresh stream.
5. Exchange the order of an older decision, a new acceptance and the new matching state. Keep command identities, epochs and causal constraints fixed. A stale decision must not cancel its successor. A genuine newer interruption must still work. For observations, validate subscription membership before either the clock or the value changes.

Use controlled transport gates and event delivery. Avoid sleeps. Allow time to advance only when the deadline or backoff is the input being tested. Pin the subject and evidence to the same source revision.

## Choose the least expensive useful check

| Level | Use when | Exit evidence |
|---|---|---|
| 0 | Local computation with unchanged ownership and observable timing | Existing tests or a small example cover the changed decision |
| 1 | A flag, derived value, cache or owner changes | A history pair, an invariant and all invalidation sites are accounted for |
| 2 | Two orderable events, reentry, retries or late cleanup can matter | A constrained order table, a failing control and a legitimate operation that still succeeds |
| 3 | Histories are being merged, example tests miss a plausible mutation, or several orderings interact | A bounded alphabet, a counterexample or closed relation, and a test that detects an intentionally broken transition |
| 4 | The claim depends on cooperation across machines or the actual dispatch boundary | A composed invariant or a controlled product replay with a matching positive control and stated omissions |

These are choices of evidence. Go directly to a small product probe if the uncertainty is about real callback order. Use a token diagram for ownership or capacity, a table for a few events, and explicit exploration for a compact finite decision. A layer crossing does not justify modeling the whole system.

Bound exploration by roles and identities. Start with two distinguishable owners, a live and a retired operation and one collision. Merge identifiers only when renaming preserves all comparisons, ordering and outputs. Swap independent inputs only after checking both orders agree on observations and successor behavior. Report a limit hit as incomplete. A finite safety result cannot guarantee eventual progress without assumptions about scheduling, clock and response delivery.

## Return evidence to normal development

Find an existing test with the same precondition, event order and observation point. Strengthen it in place when possible. Save the shortest decisive trace and a positive control in the owning suite. Check that removing the relevant guard or redirecting one successor makes the test fail. Do not ship every generated trace, add a second approval stage or make exploration part of the runtime.

Use the [optional state design skill](../../.agents/skills/state-machine-design/SKILL.md) for a short worksheet and a finite example. Record the changed decision, evidence, scope, uncovered cases and what would change the choice. Leave exploratory histories and benchmark output outside the tracked design guide.
