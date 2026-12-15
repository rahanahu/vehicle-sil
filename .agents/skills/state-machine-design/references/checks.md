# Evidence worksheet

Use only the relevant lines. Do not create a separate tracking document for every change.

- Subject and revision, decision, consumer and observation point
- Fact, owner, creation, retirement, pending obligations and allowed diagnostics
- Prefix A, prefix B, common continuation and expected difference
- Positive control, negative control, earliest mismatch and evidence that the test catches it
- Existing test to retain or strengthen, assumptions and untested boundaries

For a queue, check admission in both directions and the first permitted action after receipt. For a connection change, cross same versus different target with unsynchronized versus ready. For reentry, let the listener close or abort synchronously, then count transport calls and remaining timers. For an old reply, place it before acceptance, between acceptance and matching state, and after completion. Preserve causality. A product replay can go straight into an existing harness.

## Optional finite check

From the repository root run the following with Python 3.11 or later. On Windows use the available Python launcher, for example `py -3.11`.

```sh
python3 -B .agents/skills/state-machine-design/scripts/statecheck.py
```

The built-in check must detect a deliberately forgotten press. To use the helper from a scratch file, put the helper directory on the import path in that experiment. A machine is an initial state, a pure total transition and an observation. A transition returns the next state and an ordered output. Use immutable, hashable values, a finite input tuple in stable order and explicit behavior for refused inputs.

```python
from statecheck import classes, compare

def step(n, event):
    if event == "start":
        return min(n + 1, 2), ()
    return 0, ("busy" if n else "free",)

inputs = ("start", "check")
machine = (0, step, lambda n: bool(n))
blocks, paths = classes(machine, inputs, cap=20)
assert blocks[1] == blocks[2]
same_now = lambda n: None
result = compare((0, step, same_now), (1, step, same_now), inputs)
assert not result["equal"] and result["word"] == ("check",)
```

Use `paths` to reproduce a history. To check a proposed merge, compare the two reached states and replay a distinguishing continuation against the real boundary. Equal classes depend on the selected observations. If the count becomes observable, use `lambda n: n` and rerun. Do not compare private fields when the contract concerns only public effects.

`compare` returns a shortest distinguishing input sequence by breadth-first search or the number of reachable pairs and checked transitions. The empty word indicates different initial observations. `classes` refines partitions by output and successor classes. A `Limit` exception is incomplete evidence. Keep experiments small. Prefix storage can grow quadratically with depth. Neither function schedules threads, proves liveness or tests the product by itself. Use an independent oracle to challenge a shared specification.
