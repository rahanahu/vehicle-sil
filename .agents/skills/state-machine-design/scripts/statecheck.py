"""Small finite-machine checks for developer experiments, Python 3.11+.

A pure total step(state, input) returns (successor, ordered_output).
Use pure observations and immutable, hashable model values. Python equality
must be a stable equivalence relation respected by transitions and observations.
Normalize NaNs and tag distinct meanings such as False and 0 before use.
These preconditions are unchecked. Include rejected inputs explicitly.
All results are relative to the supplied alphabet, transitions and observations.
"""
from collections import deque


class Limit(RuntimeError):
    """Incomplete search. Never treat a limit hit as equivalence."""


def _alphabet(inputs):
    items = tuple(inputs)
    if not items or len(items) != len(set(items)):
        raise ValueError("supply nonempty, distinct inputs in a stable order")
    return items


def _word(parent, end):
    result = []
    while parent[end] is not None:
        end, event = parent[end]
        result.append(event)
    return tuple(reversed(result))


def _push(parent, queue, src, event, dst, cap):
    if dst not in parent:
        if len(parent) >= cap:
            raise Limit(f"incomplete at {cap} states")
        parent[dst] = src, event
        queue.append(dst)


def compare(left, right, inputs, *, cap=10000):
    """Breadth-first product. Each side is (initial, step, observe).
    A mismatch gives a shortest word in input count. An empty word is significant.
    """
    items = _alphabet(inputs)
    if cap < 1:
        raise ValueError("cap must be positive")
    a, step1, show1 = left
    b, step2, show2 = right
    root = a, b
    queue, parent = deque([root]), {root: None}
    if show1(a) != show2(b):
        return dict(equal=False, word=(), left=show1(a), right=show2(b))
    while queue:
        src = x, y = queue.popleft()
        for event in items:
            u, out1 = step1(x, event)
            v, out2 = step2(y, event)
            p, q = (out1, show1(u)), (out2, show2(v))
            if p != q:
                return dict(equal=False, word=_word(parent, src) + (event,), left=p, right=q)
            _push(parent, queue, src, event, (u, v), cap)
    return dict(equal=True, pairs=len(parent), edges=len(parent) * len(items))


def classes(machine, inputs, *, cap=10000):
    """Return {state: class_id}, {state: shortest prefix}. No product code is run."""
    items = _alphabet(inputs)
    if cap < 1:
        raise ValueError("cap must be positive")
    start, step, show = machine
    queue, parent, rows = deque([start]), {start: None}, {}
    while queue:
        src = queue.popleft()
        rows[src] = []
        for event in items:
            dst, out = step(src, event)
            _push(parent, queue, src, event, dst, cap)
            rows[src].append((dst, out))
    color = dict.fromkeys(rows, 0)
    while True:
        ids, nxt = {}, {}
        for s, row in rows.items():
            label = show(s), tuple((out, color[t]) for t, out in row)
            nxt[s] = ids.setdefault(label, len(ids))
        if nxt == color:
            return color, {s: _word(parent, s) for s in rows}
        color = nxt


def _demo():
    # An idle click can be a valid standalone action. An invalidated press cannot.
    def transition(forget):
        def step(s, a):
            if a == "press":
                return "fixed", ()
            if a == "swap" and s == "fixed":
                return ("idle" if forget else "lost"), ()
            if a == "click":
                return "idle", (() if s == "lost" else ("post",))
            return s, ()
        return step

    events = ("press", "swap", "click")
    ref = ("idle", transition(False), lambda _: None)
    bad = ("idle", transition(True), lambda _: None)
    if compare(ref, bad, events).get("word") != events:
        raise RuntimeError("missed the negative control")
    if not compare(ref, ref, events)["equal"] or len(set(classes(ref, events)[0].values())) != 3:
        raise RuntimeError("failed the positive control")
    print("Self-test passed. Detected the lost-press mutant on press, swap, click.")


if __name__ == "__main__":
    _demo()
