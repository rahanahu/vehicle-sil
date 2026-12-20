# GUI operation contracts

This is a guide to the API and its regression tests. If they disagree, check the implementation and intended behavior. Update this guide only when a guarantee, its owner or a reference changes.

## Desktop input and run identity

### Scope for implementation and review

- In Angular, Web Components and DOM bindings, protect ordinary mouse and keyboard use, including switching between them. A click, held key, drag, edit or confirmation can overlap a run change, reconnect or re-render. Even a rare timing race is in scope if an ordinary operation can reach it.
- Unless explicitly supported, overlapping activations of the same control (such as pressing both mouse buttons or clicking while holding Space) and host code that hides or fabricates part of a gesture are outside this guarantee. Normal label activation, keyboard shortcuts and documented programmatic actions remain supported.
- Treat findings that occur only with unsupported input as non-blocking. Avoid adding state, listeners or timers solely for that case. Block a merge if supported use exposes the same defect or the defect violates another contract. These limits apply only to interpreting UI input. All client core, GUI server and C++ guarantees still apply.

### Target selection

The DOM binding owns the interval from press to activation. [Built-in buttons](../../gui/client/src/elements/target-pin.ts) accept a physical click only for the button or its label associated at press time. Missing and invalidated presses are discarded. A later independent activation can start immediately. A standalone `.click()`, an implicit form submit and a standalone select change have their own entry points. A browser event without origin information can be indistinguishable from a standalone activation.

Run identity includes both server instance and run ID. A turn away and back still invalidates a press. For link-sensitive actions, a reconnect also invalidates it. [Direct calls](../../gui/client/README.md) select their target once at invocation unless supplied explicitly. Queuing and validation before dispatch stay in the client. Touch, multitouch, pen and combinations involving them are outside the desktop contract and can still issue commands.

## New run and paused readiness

`front.run.start()` starts a new execution only. An observed active run is refused before transport. `if_current` protects the registered target at the server, which also excludes concurrent starts. Existing runs remain available through `current()` and explicit pinned operations.

At the GUI server (`ServeRuntime`), one `POST api/run` request falls back to single-run (`serve --once`) only when the configuration is inherently single-run, no resident could be prepared/spawned, or `run` is provably unsent (`can_accept_command()` failed before `stdin.write`). Once `stdin.write` for `run` is attempted, a write error, `run_start` timeout (`504 command-timeout`), or pre-confirmation process exit/end (`502 launcher-output`) carries `detail.mutated: true`, cleans up the resident, and never resends `run` automatically; an explicit matching-ID refusal (`accepted: false`) preserves its reason (`502 launcher-output`, `detail.mutated: false`) without single-run bypass. See [ServeRuntime regressions](../../gui/server/tests/test_serve_runtime_inprocess.py).

`front.run.start()` evaluates fresh-start readiness through one pure evaluator (`evaluateFreshStart`) on the same target `T = (instance, run_id)` and WebSocket connection epoch `L`: both general variable sync (`variables.status === 'ready'`) and the server's C++-proven initial catalog (`variables.initial.state === 'ready'`, strict Protocol v7 with no `off` and no unknown fallback) must be established. `start({ start_paused: true }, { waitUntil: 'ready' })` additionally requires the launcher-reported initial stop point (`paused`, `holding`, and `paused_at_ns === 0n`; preview `paused` during startup is never confused with hold release). A replacement, disconnect (`L` change), end, stop request, or `initial.failed` invalidates the wait, and the client rechecks right before sending and right before returning (catching synchronous subscriber disconnects). Late-attached `RunHandle.ready()` keeps existing general sync rules without requiring `initial.ready` or initial holding.

Step-0 `parameters` always start paused internally, wait for `initial.ready` plus initial holding, and validate every item before issuing any `POST /api/write`: target peer eligibility (`step0_eligible === true`, required controllable ECUs only) is checked first (`not-step0-target`, distinct from `unknown-variable`), followed by variable existence, `role === 'parameter'`, `writable === true`, type, enum item, and range (any invalid item issues zero write POSTs). Staging sends one batch write with `requireAllQueued: true`, requiring both `all_queued === true` and a valid `seq`. `POST /api/write` may include `operation_record` (`{seq, state, done, peers}`, omitted when unavailable/evicted), which the client monotonically merges with WebSocket `operation` notifications (never rewinding a more-progressed WebSocket state) so per-ECU receipt/rejection diagnostics are preserved regardless of HTTP vs WebSocket arrival order. Receipt confirms queueing only; application occurs at the first step. On partial receipt, `all_queued !== true`, missing `seq`, or a lost write/resume response, the client never auto-resumes, never auto-resends, and never auto-stops; it preserves observed `(T, stage, seq, operation)` and `reset` refusal so the caller can inspect state, stop the run, and start a fresh run. When `start_paused` is false, the client registers the `applied` watcher before sending a guarded single `Resume` (re-evaluating right before physical send), enforces the single absolute wall-clock `timeoutMs` deadline across Resume and `applied` even on `waitUntil: 'accepted'` (preserving observed `operation` and `resume_outcome`, cleaning up timers/listeners in `finally`, and leaving non-parameter `accepted` early return untouched), and cleans up the watcher if `Resume` is refused. Concurrent time operations from another tab or external client during Step-0 staging are not atomically serialized and are outside this guarantee. See [fresh-start and Step-0 regressions](../../gui/client/src/front-initial-start.spec.ts).

## Stop during reconnect

If the client knows the [instance and run ID](../../gui/protocol/README.md#run-targeting-instance-and-run_id) when `stop()` or `forceStop()` is called during reconnect, it keeps that target. After sync it can send to the same run, but [never forwards the stop to a replacement](../../gui/client/src/front-run.spec.ts).

## Writes to one variable

- For the same variable, the client lets `enqueue` supersede an older **unsent** `writeLatest` value. [Once a send starts](../../gui/client/src/front-variable.spec.ts), `enqueue` waits its turn and a later `writeLatest` cannot overtake it.
- An older result cannot replace [a newer write's settled `write_status`](../../gui/client/src/variable-binding.spec.ts). A failed wait can still update `problem`. Aborting the wait alone does not cancel the write.
- If [waiting for application](../../gui/client/README.md#one-variable-clientvariableref) times out after queueing, the outcome is [`unknown`](../../gui/client/src/front-variable.spec.ts). Retrying can repeat the write.

### Ordinary input at a pause

Each `front.createManualInputs()` scope keeps the most recent ordinary edit per ECU and variable at the same confirmed pause. Observed time advancement, link or Run changes, and screen closure discard the draft. Only that scope's Step and Resume can send its batch. They reuse the regular write queue and revalidate at transport. `all_queued: true` in the `/api/write` reply confirms receipt by every target, so time can advance before application. A request consumed by Step or Resume is never automatically repeated. A failure or lost answer can leave writes queued at some targets. The write and time requests are separate, and another client can act before this client observes the new state. See the [manual input regressions](../../gui/client/src/manual-inputs.spec.ts).

## Time commands and readings

- With `wait: true`, [HTTP 200](../../gui/protocol/README.md#time-commands-apitime) carries the launcher's decision, including refusals. [Without waiting](../../gui/server/tests/test_time_correlation.py), it confirms forwarding only.
- For [step and runUntil](../../gui/client/README.md#run-time-and-until), the client also needs WebSocket state confirming [the exact stop](../../gui/client/src/front-time.spec.ts) at the accepted target and epoch with the initial hold cleared. Live variable updates can arrive later.
- For [step-and-read](../../gui/protocol/README.md#endpoints), the GUI server checks that the snapshot for requested readings still matches the confirmed stop. [Pausing again at the same time](../../gui/server/tests/test_step_coordinator_regressions.py) in a different epoch during the read invalidates the snapshot.
