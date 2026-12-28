r"""What the writes of a run became, written as a scenario (docs/scenario.md): the record behind GET api/recording.

The server keeps, for each run, every write it gave the launcher's control server (POST api/write: from every
screen and every tool that uses this GUI server, not only one screen) and looks at the results of their operations
as every screen sees them: each peer's part of a write that was applied is kept with the time of the step it was
applied at. Nothing else is kept: time commands, writes that were late, refused or whose result is unknown, and
writes that other control clients made to the launcher's control server directly. The record is plain data; the
YAML is made when it is asked for.

The YAML is made by hand, not by a YAML library, so that what is written is exactly what the launcher reads:
- a variable `<participant>.<name>` is a plain key only when it is made of letters, digits, '_', '-' and '.',
  starts with a letter or '_' and has a '.'; else it is a double-quoted string, with every character that is not
  printable ASCII escaped as \uXXXX or \UXXXXXXXX (never \xNN: the launcher's YAML reader takes \xNN as one raw
  byte, not as the character U+00NN), so that no line break, tab, BOM or control character reaches the file as
  itself;
- an enum value is its item's name, always double-quoted (a name such as `on`, `null` or `1` stays a name); when
  the name is not known (or not unique) it is the item's value (a number);
- a real is written so that YAML 1.1 and 1.2 both read a number: with a '.' always (1.0, 1.0e+20); a number that
  is not finite is never written (the server's check of a write refuses it, and it is skipped here if it came);
- an integer is written as it is (the check of a write keeps it in 64 bits);
- a write to a participant whose name has a '.' is left out, and a comment says so: a scenario names a variable
  `<participant>.<name>` and the participant's name ends at the first '.'.
"""

from __future__ import annotations

from collections.abc import Mapping, Sequence
import math
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .launcher import STEP_MS_MAX
from .paths import ConfigRoot
from .project import load_project, validate_directory_chain

FORMAT = 2  # vehicle_sil_scenario
MAX_WRITES = 2000  # values kept per run; later ones are counted in `omitted`
MAX_OPEN = 512  # writes waiting for their result; the oldest are given up beyond it

# A plain key: a letter or '_' first, and a '.' (as every `<participant>.<name>` has): never a bool, null or number
PLAIN_KEY = re.compile(r"^[A-Za-z_][A-Za-z0-9_\-]*(\.[A-Za-z0-9_\-]*)+$")

_Priority = int | tuple[int, int, int]
_Entry = tuple[int, _Priority, str, str, object]
_GenKey = tuple[int, str] | None
_FINAL_STATES = frozenset({"applied", "late", "rejected", "cancelled", "invalid", "busy", "unknown"})


def _valid_ms(value: object) -> int | None:
    if isinstance(value, int) and not isinstance(value, bool) and 0 <= value <= STEP_MS_MAX:
        return value
    return None


def _merge_entry(
    merged: dict[tuple[int, str, str], tuple[Any, object]],
    at_ms: int,
    priority: Any,
    peer: str,
    name: str,
    value: object,
    *,
    max_entries: int | None = None,
) -> bool:
    """Merges one applied write by `(at_ms, peer, name)`, keeping the higher priority value.

    Returns True if kept (inserted or compared against an existing entry), False if omitted by `max_entries`.
    """
    slot = (at_ms, peer, name)
    existing = merged.get(slot)
    if existing is not None:
        if priority >= existing[0]:
            merged[slot] = (priority, value)
        return True
    if max_entries is not None and len(merged) >= max_entries:
        return False
    merged[slot] = (priority, value)
    return True


def recordings_directory(root: ConfigRoot) -> str | None:
    """The configured root-relative recordings directory from `vehicle-sil.yaml`, or `None` when absent."""
    project = load_project(root)
    return project.recordings if project is not None else None


def resolve_recordings_dir(root: ConfigRoot) -> Path | None:
    """The resolved recordings directory under `root.root` when `paths.recordings` is configured, else `None`.

    Validates that every existing component in the directory chain is a real directory under `root.root`
    (no symbolic links or escapes).
    """
    relative = recordings_directory(root)
    if relative is None:
        return None
    _, resolved = validate_directory_chain(root, relative, field="paths.recordings")
    return resolved


@dataclass
class _Open:
    writes: dict[str, dict[str, tuple[int, object]]]  # peer -> name -> (write_order, value)
    requested_at_ms: int | None = None
    done_peers: set[str] = field(default_factory=set)
    targets: dict[str, tuple[str, int]] | None = None
    peer_generations: dict[str, int] | None = None
    enums: dict[tuple[str, str], list[dict] | None] | None = None


@dataclass
class Recording:
    """The applied writes of one run. `available` is False (with `reason`) for a run whose writes are not
    recorded (no variables, or a scenario that the launcher plays)."""
    available: bool = True
    reason: str | None = None
    omitted: int = 0
    unknown_writes: int = 0
    _entries: dict[tuple[str, _GenKey, int, str], tuple[tuple[int, int, int], object]] = field(default_factory=dict)
    _entry_enums: dict[tuple[str, _GenKey, int, str], list[dict] | None] = field(default_factory=dict)
    _gen_omitted: dict[tuple[str, _GenKey], int] = field(default_factory=dict)
    _open: dict[int, _Open] = field(default_factory=dict)

    def record_unknown_write(self) -> None:
        """Records that a write request had an unknown response (timeout/disconnect before confirmation).

        The write is not resent automatically and cannot be included in the recorded scenario YAML.
        """
        if not self.available:
            return
        self.unknown_writes += 1

    @property
    def entries(self) -> list[tuple[int, tuple[int, int, int], str, str, object]]:
        """Merged applied writes as `(applied_at_ms, priority, peer, name, value)` tuples."""
        return [
            (at_ms, priority, peer, name, value)
            for (peer, _gen_key, at_ms, name), (priority, value) in self._entries.items()
        ]

    def wrote(
        self,
        seq: int,
        writes: list[tuple[str, str, object]],
        operation: dict | None,
        requested_at_ms: int | None = None,
        *,
        targets: Mapping[str, tuple[str, int]] | None = None,
        peer_generations: Mapping[str, int] | None = None,
        enums: Mapping[tuple[str, str], list[dict] | None] | None = None,
    ) -> None:
        """A write the control server took (its operation's number), its operation as known now (its result
        may have come before the write's answer), and the requested virtual time in ms (None when omitted)."""
        if not self.available:
            return
        by_peer: dict[str, dict[str, tuple[int, object]]] = {}
        for write_order, (peer, name, value) in enumerate(writes):
            by_peer.setdefault(peer, {})[name] = (write_order, value)
        copied_targets = dict(targets) if targets is not None else None
        copied_gens = dict(peer_generations) if peer_generations is not None else None
        copied_enums = (
            {k: ([dict(item) for item in v] if v is not None else None) for k, v in enums.items()}
            if enums is not None
            else None
        )
        self._open[seq] = _Open(
            by_peer,
            _valid_ms(requested_at_ms),
            targets=copied_targets,
            peer_generations=copied_gens,
            enums=copied_enums,
        )
        while len(self._open) > MAX_OPEN:
            del self._open[next(iter(self._open))]
        if operation is not None:
            self.on_operation(operation)

    def on_operation(self, operation: dict) -> None:
        """An operation's state (the `operation` message): the peers whose part is applied are kept."""
        seq = operation.get("seq")
        if not isinstance(seq, int) or isinstance(seq, bool):
            return
        entry = self._open.get(seq)
        if entry is None:
            return
        peers = operation.get("peers") or {}
        tagged = entry.targets is not None or entry.peer_generations is not None
        for peer, result in peers.items():
            if peer in entry.done_peers or not isinstance(result, dict) or peer not in entry.writes:
                continue
            state = result.get("state")
            at_ms = _valid_ms(result.get("applied_at_ms"))
            if state == "applied" and at_ms is not None:
                entry.done_peers.add(peer)
                effective_at_ms = at_ms if entry.requested_at_ms is None else entry.requested_at_ms
                if tagged:
                    gen_seq = entry.peer_generations.get(peer, 1) if entry.peer_generations is not None else 1
                    inc = entry.targets[peer][0] if (entry.targets is not None and peer in entry.targets) else ""
                    gen_key: _GenKey = (gen_seq, inc)
                else:
                    gen_key = None
                for name, (write_order, value) in entry.writes[peer].items():
                    has_enum_meta = entry.enums is not None and (peer, name) in entry.enums
                    enum_items = entry.enums.get((peer, name)) if has_enum_meta and entry.enums is not None else None
                    self._keep(
                        at_ms,
                        (effective_at_ms, seq, write_order),
                        peer,
                        name,
                        value,
                        gen_key=gen_key,
                        has_enum_meta=has_enum_meta,
                        enum_items=enum_items,
                    )
            elif state in _FINAL_STATES or operation.get("done"):
                entry.done_peers.add(peer)
        if operation.get("done"):
            del self._open[seq]

    def _keep(
        self,
        at_ms: int,
        priority: tuple[int, int, int],
        peer: str,
        name: str,
        value: object,
        *,
        gen_key: _GenKey = None,
        has_enum_meta: bool = False,
        enum_items: list[dict] | None = None,
    ) -> None:
        slot = (peer, gen_key, at_ms, name)
        existing = self._entries.get(slot)
        if existing is not None:
            if priority >= existing[0]:
                self._entries[slot] = (priority, value)
                if has_enum_meta:
                    self._entry_enums[slot] = [dict(item) for item in enum_items] if enum_items is not None else None
                else:
                    self._entry_enums.pop(slot, None)
            return
        if len(self._entries) >= MAX_WRITES:
            self.omitted += 1
            if gen_key is not None:
                omitted_key = (peer, gen_key)
                if omitted_key in self._gen_omitted or len(self._gen_omitted) < MAX_OPEN:
                    self._gen_omitted[omitted_key] = self._gen_omitted.get(omitted_key, 0) + 1
            return
        self._entries[slot] = (priority, value)
        if has_enum_meta:
            self._entry_enums[slot] = [dict(item) for item in enum_items] if enum_items is not None else None

    def to_json(
        self,
        run_id: str,
        file: str,
        state: str,
        enums: dict[tuple[str, str], list[dict]],
        end_ms: int | None = None,
        directory: str | None = None,
        *,
        kept_inputs: dict[str, dict[str, dict[str, object]]] | None = None,
    ) -> dict:
        """What GET api/recording answers for this run. enums: the items of each enum variable, by (peer, name);
        end_ms: the virtual time the run ended at, when finalized (None while running or if not started);
        directory: optional root-relative recordings directory from `vehicle-sil.yaml`;
        kept_inputs: GUI-admitted retained inputs per peer and variable (populated even when `available` is False)."""
        text: str | None = None
        writes_count = 0
        omitted_count = self.omitted
        steps = 0
        reason = self.reason
        final_end_ms = _valid_end_ms(end_ms) if self.available else None
        segments: list[dict[str, object]] | None = None
        if self.available:
            tagged_peer_gens: dict[str, set[tuple[int, str]]] = {}
            for peer, gk, _, _ in self._entries:
                if gk is not None:
                    tagged_peer_gens.setdefault(peer, set()).add(gk)
            for peer, gk in self._gen_omitted:
                if gk is not None:
                    tagged_peer_gens.setdefault(peer, set()).add(gk)
            if tagged_peer_gens:
                ordered_gens = {peer: sorted(gens) for peer, gens in tagged_peer_gens.items()}
                wave_count = max(len(gs) for gs in ordered_gens.values())
                unattributed_omitted = max(0, self.omitted - sum(self._gen_omitted.values()))
                segments = []
                total_skipped = 0
                for wave_idx in range(wave_count):
                    is_last = wave_idx == wave_count - 1
                    seg_end_in = final_end_ms if is_last else None
                    wave_peer_gens = {
                        peer: gs[wave_idx]
                        for peer, gs in ordered_gens.items()
                        if wave_idx < len(gs)
                    }
                    seg_merged: dict[tuple[int, str, str], tuple[tuple[int, int, int], object]] = {}
                    seg_entry_enums: dict[tuple[int, str, str], list[dict] | None] = {}
                    for (peer, gk, at_ms, var), val in self._entries.items():
                        if (gk is not None and wave_peer_gens.get(peer) == gk) or (gk is None and wave_idx == 0):
                            seg_merged[(at_ms, peer, var)] = val
                            if (peer, gk, at_ms, var) in self._entry_enums:
                                seg_entry_enums[(at_ms, peer, var)] = self._entry_enums[(peer, gk, at_ms, var)]
                    seg_omitted_base = sum(
                        self._gen_omitted.get((peer, gk), 0) for peer, gk in wave_peer_gens.items()
                    )
                    render_omitted = self.omitted if (wave_count == 1 and unattributed_omitted > 0) else seg_omitted_base
                    seg_name = (
                        f"recorded from {file} (run {run_id})"
                        if wave_count == 1
                        else f"recorded from {file} (run {run_id}, generation {wave_idx + 1})"
                    )
                    seg_text, seg_steps, seg_skipped, seg_used_end = _render_scenario_yaml(
                        seg_merged,
                        seg_name,
                        enums,
                        render_omitted,
                        seg_end_in,
                        unknown_writes=self.unknown_writes if is_last else 0,
                        entry_enums=seg_entry_enums,
                    )
                    total_skipped += seg_skipped
                    seg_end_out = seg_used_end if seg_steps > 0 else seg_end_in
                    seg_peers = {
                        peer: {"generation": gk[0], "incarnation": gk[1]}
                        for peer, gk in sorted(wave_peer_gens.items())
                    }
                    segments.append(
                        {
                            "index": wave_idx,
                            "peers": seg_peers,
                            "writes": len(seg_merged) - seg_skipped,
                            "omitted": seg_omitted_base + seg_skipped,
                            "steps": seg_steps,
                            "end_ms": seg_end_out,
                            "yaml": seg_text,
                        }
                    )
                if len(segments) == 1:
                    only = segments[0]
                    text = only["yaml"]  # type: ignore[assignment]
                    writes_count = int(only["writes"])  # type: ignore[arg-type]
                    omitted_count = self.omitted + total_skipped
                    steps = int(only["steps"])  # type: ignore[arg-type]
                    final_end_ms = only["end_ms"]  # type: ignore[assignment]
                    if steps == 0:
                        if self.unknown_writes > 0:
                            reason = (
                                f"no confirmed applied write is recorded ({self.unknown_writes} write(s) had an unknown "
                                "response and were not resent or recorded)"
                            )
                        else:
                            reason = (
                                "no write made through this GUI server has been applied in this run yet: write variables "
                                "(the variables screen, or POST api/write), then save again"
                            )
                    else:
                        reason = None
                else:
                    text = None
                    if any(s["yaml"] is not None for s in segments):
                        reason = (
                            "writes were applied across multiple peer launch generations: "
                            "save each generation separately from segments"
                        )
                    elif self.unknown_writes > 0:
                        reason = (
                            f"no replayable applied write is recorded ({self.unknown_writes} write(s) had an unknown "
                            "response and were not resent or recorded)"
                        )
                    else:
                        reason = (
                            "no replayable applied write is recorded across peer launch generations "
                            "(all applied writes were omitted)"
                        )
                    writes_count = sum(int(s["writes"]) for s in segments)  # type: ignore[arg-type]
                    omitted_count = self.omitted + total_skipped
                    steps = sum(int(s["steps"]) for s in segments)  # type: ignore[arg-type]
                    final_end_ms = segments[-1]["end_ms"]  # type: ignore[assignment]
            else:
                skipped = 0
                if self._entries:
                    legacy_merged = {
                        (at_ms, peer, var): val
                        for (peer, _gk, at_ms, var), val in self._entries.items()
                    }
                    legacy_entry_enums = {
                        (at_ms, peer, var): items
                        for (peer, _gk, at_ms, var), items in self._entry_enums.items()
                    }
                    text, steps, skipped, used_end_ms = _render_scenario_yaml(
                        legacy_merged,
                        f"recorded from {file} (run {run_id})",
                        enums,
                        self.omitted,
                        final_end_ms,
                        unknown_writes=self.unknown_writes,
                        entry_enums=legacy_entry_enums,
                    )
                    if steps > 0:
                        final_end_ms = used_end_ms
                writes_count = len(self._entries) - skipped
                omitted_count = self.omitted + skipped
                if steps == 0:
                    if self.unknown_writes > 0:
                        reason = (
                            f"no confirmed applied write is recorded ({self.unknown_writes} write(s) had an unknown "
                            "response and were not resent or recorded)"
                        )
                    else:
                        reason = (
                            "no write made through this GUI server has been applied in this run yet: write variables "
                            "(the variables screen, or POST api/write), then save again"
                        )
                else:
                    reason = None
        out: dict[str, object] = {
            "run_id": str(run_id), "file": file, "state": state, "available": self.available,
            "reason": reason if text is None else None, "writes": writes_count,
            "omitted": omitted_count, "steps": steps, "end_ms": final_end_ms, "yaml": text,
        }
        if self.unknown_writes > 0:
            out["unrecorded_unknown"] = self.unknown_writes
        if directory is not None:
            out["directory"] = directory
        if kept_inputs:
            non_empty = {peer: dict(vars_map) for peer, vars_map in kept_inputs.items() if vars_map}
            if non_empty:
                out["kept_inputs"] = non_empty
        if segments is not None:
            out["segments"] = segments
        return out


# ------------------------------------------------------------ YAML


def _escape(text: str) -> str:
    out = []
    for ch in text:
        code = ord(ch)
        if ch == '"':
            out.append('\\"')
        elif ch == "\\":
            out.append("\\\\")
        elif 0x20 <= code < 0x7F:
            out.append(ch)
        elif code <= 0xFFFF:  # \u00NN also below 0x100: the launcher reads \xNN as one raw byte
            out.append(f"\\u{code:04x}")
        else:
            out.append(f"\\U{code:08x}")
    return '"' + "".join(out) + '"'


def quoted(text: str) -> str:
    """A YAML double-quoted scalar of any text: only printable ASCII is written as itself. Raises ValueError for
    a lone surrogate (not a character)."""
    if any(0xD800 <= ord(ch) <= 0xDFFF for ch in text):
        raise ValueError("a lone surrogate is not a character")
    return _escape(text)


def key(text: str) -> str:
    """A mapping key: plain when it cannot be read as anything but this text, else double-quoted."""
    return text if PLAIN_KEY.match(text) else quoted(text)


def number(value: object) -> str:
    """An integer or a finite real as YAML 1.1 and 1.2 both read it (a real always has a '.'). Raises ValueError
    for a value that is not a number or not finite."""
    if isinstance(value, bool):
        raise ValueError("a bool is not a number")
    if isinstance(value, int):
        return str(value)
    if not isinstance(value, float) or not math.isfinite(value):
        raise ValueError(f"{value!r} is not a finite number")
    text = repr(value)  # the shortest text that reads back as the same double: 50.0, 1e+20, 1.5e-07
    mantissa, e, exponent = text.partition("e")
    if "." not in mantissa:
        mantissa += ".0"
    return mantissa + (e + exponent if e else "")


def value_text(value: object, items: list[dict] | None) -> str:
    """A value of a set: true/false, a number, or an enum item's name (quoted)."""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, str):
        return quoted(value)
    if items is not None and isinstance(value, int):
        names = [i["name"] for i in items if i.get("value") == value and isinstance(i.get("name"), str)]
        if len(names) == 1 and sum(i.get("name") == names[0] for i in items) == 1:
            return quoted(names[0])
    return number(value)


MAX_LEFT_OUT_LINES = 20  # comment lines that name a write left out


def _valid_end_ms(end_ms: object, last: int | None = None) -> int | None:
    if not (isinstance(end_ms, int) and not isinstance(end_ms, bool) and 0 <= end_ms <= STEP_MS_MAX):
        return None
    if last is not None and end_ms < last:
        return None
    return end_ms


def _render_scenario_yaml(
    merged: Mapping[tuple[int, str, str], tuple[Any, object]],
    name: str,
    enums: dict[tuple[str, str], list[dict]],
    omitted: int,
    end_ms: int | None = None,
    *,
    unknown_writes: int = 0,
    entry_enums: Mapping[tuple[int, str, str], list[dict] | None] | None = None,
) -> tuple[str | None, int, int, int | None]:
    by_time: dict[int, dict[str, str]] = {}
    skipped = 0
    dotted: dict[str, None] = {}  # variables left out: the participant's name has a '.'
    ordered = sorted(merged.items(), key=lambda item: (item[0][0], item[1][0]))
    for (at_ms, peer, var), (_, value) in ordered:
        try:
            line_key = key(f"{peer}.{var}")
            if entry_enums is not None and (at_ms, peer, var) in entry_enums:
                var_enum = entry_enums[(at_ms, peer, var)]
            else:
                var_enum = enums.get((peer, var))
            text = value_text(value, var_enum)
        except ValueError:
            skipped += 1
            continue
        if "." in peer:
            skipped += 1
            dotted[line_key] = None
            continue
        by_time.setdefault(at_ms, {})[line_key] = text
    if not by_time:
        return None, 0, skipped, None
    last = max(by_time)
    valid_end = _valid_end_ms(end_ms, last)
    lines = ["# Written by vehicle-sil-gui: the writes made through the GUI server in the run named below (from every",
             "# screen and tool that used it) that were applied, each at the time of the step it was applied at.",
             "# Not here: pauses and steps of the time, writes that were not applied (docs/gui.md)."]
    if valid_end is None:
        lines.append(f"# No end_ms recorded: this scenario ends at its last step ({last} ms).")
    lines.extend([
        "# Add expect and wait_until steps to check what the ECUs do (docs/scenario.md), for example:",
        "#  - expect: { Engine.engine.speed: { ge: 1500 } }",
        "#    within_ms: 500",
        "#  - wait_until: { Engine.engine.speed: { ge: 1500 } }",
        "#    timeout_ms: 500",
    ])
    if omitted:
        lines.append(f"# {omitted} more applied writes are not here: the record keeps at most {MAX_WRITES}.")
    if unknown_writes:
        lines.append(
            f"# {unknown_writes} write(s) had an unknown response (timeout or disconnect before confirmation) "
            "and are not recorded here; they were not resent."
        )
    if dotted:
        lines.append(f"# Left out: {len(dotted)} variables of participants whose name has a '.' (a scenario names a "
                     "variable <participant>.<name>, and the participant's name ends at the first '.'):")
        lines += [f"#   {k}" for k in list(dotted)[:MAX_LEFT_OUT_LINES]]
    if skipped > len(dotted):
        lines.append(f"# Left out: {skipped - len(dotted)} values that a scenario cannot hold (not a finite number).")
    try:
        name_text = quoted(name)
    except ValueError:
        name_text = '"recorded"'
    lines += [f"vehicle_sil_scenario: {FORMAT}", f"name: {name_text}"]
    if valid_end is not None:
        lines.append(f"end_ms: {valid_end}")
    lines.append("steps:")
    prev_ms: int | None = None
    for at_ms in sorted(by_time):
        if prev_ms is None:
            lines.append(f"  - at_ms: {at_ms}")
        else:
            lines.append(f"  - after_ms: {at_ms - prev_ms}")
        prev_ms = at_ms
        lines.append("    set:")
        lines += [f"      {k}: {v}" for k, v in by_time[at_ms].items()]
    return "\n".join(lines) + "\n", len(by_time), skipped, valid_end


def _build_scenario_yaml(entries: Sequence[_Entry], name: str,
                         enums: dict[tuple[str, str], list[dict]], omitted: int,
                         end_ms: int | None = None) -> tuple[str | None, int, int, int | None]:
    merged: dict[tuple[int, str, str], tuple[Any, object]] = {}
    for at_ms, priority, peer, var, value in entries:
        _merge_entry(merged, at_ms, priority, peer, var, value)
    return _render_scenario_yaml(merged, name, enums, omitted, end_ms)


def scenario_yaml(entries: Sequence[_Entry], name: str,
                  enums: dict[tuple[str, str], list[dict]], omitted: int,
                  end_ms: int | None = None) -> tuple[str | None, int, int]:
    """(the scenario, its number of steps, values left out): one `set` per time a value was applied, in the order
    of the time (the first step with `at_ms`, later steps with relative `after_ms`; the order of the writes within
    one time; a variable written twice at one time keeps its last value). The comments at the top say what was
    recorded, whether an end time is recorded, how to add `expect`/`wait_until` steps, and what was left out and why."""
    text, steps, skipped, _ = _build_scenario_yaml(entries, name, enums, omitted, end_ms)
    return text, steps, skipped
