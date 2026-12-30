"""Scenarios through the GUI server: the listing of a configuration's scenario files and its limits, a check and a
run with one (the stand-in launcher replays a recording of it), the variables while it runs; and the record of the applied writes as a
scenario's YAML (GET api/recording)."""

from __future__ import annotations

import asyncio
import math
import os
import re
import shutil
from pathlib import Path

import pytest
import yaml
from conftest import (CONTROL_FEATURES, REPOSITORY, Client, is_ended, is_synced, is_variables, manual_pages,
                      run_stub_gui)

from vehicle_sil_gui import recording
from vehicle_sil_gui.paths import ConfigFile, ConfigRoot, PathRejected
from vehicle_sil_gui.recording import Recording, key, number, quoted, scenario_yaml
from vehicle_sil_gui.scenarios import list_scenarios, relative_to_config, resolve_scenario

PASS, FAIL = "scenarios/throttle.yaml", "scenarios/fails.yaml"


def is_step(status: str, index: int | None = None):
    return lambda m: m["type"] == "event" and m["event"]["event"] == "scenario_step" and \
        m["event"]["status"] == status and (index is None or m["event"]["index"] == index)


# ---------------------------------------------------------------- the listing and its limits


def test_listing_gives_the_name_the_scenario_file_gives_itself(tmp_path: Path) -> None:
    scenarios = tmp_path / "scenarios"
    scenarios.mkdir()
    texts = {
        "plain.yaml": "vehicle_sil_scenario: 2\nname: speed tracking\nsteps: []\n",
        "quoted.yaml": "# first\nname: 'engine: idle'  # note\nsteps: []\n",
        "comment.yaml": 'name: "throttle up" # note\n',
        "indented.yaml": "steps:\n  - name: not the scenario's\n",
        "empty.yaml": "name:\n",
    }
    for name, text in texts.items():
        (scenarios / name).write_text(text, encoding="utf-8")
    (tmp_path / "sim.yaml").write_text("participants: []\n")
    _, _, files, _ = list_scenarios(ConfigRoot(tmp_path), ConfigRoot(tmp_path).resolve("sim.yaml"))
    assert {f["name"]: f["title"] for f in files} == {
        "comment.yaml": "throttle up", "empty.yaml": None, "indented.yaml": None,
        "plain.yaml": "speed tracking", "quoted.yaml": "engine: idle",
    }


def test_only_the_files_in_scenarios_next_to_the_configuration_are_listed_and_taken(tmp_path: Path) -> None:
    root = tmp_path / "root"
    (root / "bench" / "scenarios" / "deeper").mkdir(parents=True)
    (root / "bench" / "sim.yaml").write_text("vehicle_sil_simulation: 3\n")
    scenarios = root / "bench" / "scenarios"
    for name in ("a.yaml", "b.yml", ".hidden.yaml", "notes.txt", "deeper/c.yaml", "x" * 250 + ".yaml"):
        (scenarios / name).write_text("vehicle_sil_scenario: 2\n")
    outside = tmp_path / "outside.yaml"
    outside.write_text("vehicle_sil_scenario: 2\n")
    links = hasattr(os, "symlink")
    try:
        os.symlink(outside, scenarios / "link.yaml")
    except OSError:
        links = False
    config = ConfigRoot(root).resolve("bench/sim.yaml")
    directory, found, files, truncated = list_scenarios(ConfigRoot(root), config)
    assert (directory, found, truncated) == ("bench/scenarios", True, False)
    assert [f["name"] for f in files] == ["a.yaml", "b.yml", "x" * 250 + ".yaml"]  # no hidden, link, subdirectory
    cfg = ConfigRoot(root)
    assert resolve_scenario(cfg, config, "bench/scenarios/a.yaml") == "bench/scenarios/a.yaml"
    assert resolve_scenario(cfg, config, None) is None
    for wanted, code in (("bench/scenarios/../scenarios/a.yaml", "outside-root"), ("/etc/passwd.yaml", "outside-root"),
                         ("bench/scenarios/a.yaml\x00", "invalid-path"), ("bench\\scenarios\\a.yaml", "invalid-path"),
                         ("bench/scenarios/" + "y" * 1100 + ".yaml", "invalid-path"), (5, "invalid-path"),
                         ("", "invalid-path"), ("bench/scenarios/.hidden.yaml", "scenario-not-listed"),
                         ("bench/scenarios/deeper/c.yaml", "scenario-not-listed"),
                         ("bench/scenarios/notes.txt", "scenario-not-listed"),
                         ("bench/sim.yaml", "scenario-not-listed"),
                         *((("bench/scenarios/link.yaml", "scenario-not-listed"),) if links else ())):
        with pytest.raises(PathRejected) as e:
            resolve_scenario(cfg, config, wanted)
        assert e.value.code == code, wanted
    if links:  # a scenarios directory that is a link (or under one) is not read
        shutil.rmtree(scenarios)
        (tmp_path / "elsewhere").mkdir()
        (tmp_path / "elsewhere" / "a.yaml").write_text("vehicle_sil_scenario: 2\n")
        os.symlink(tmp_path / "elsewhere", scenarios)
        assert list_scenarios(cfg, config)[1:] == (False, [], False)
        with pytest.raises(PathRejected) as e:
            resolve_scenario(cfg, config, "bench/scenarios/a.yaml")
        assert e.value.code == "scenario-not-listed" and "symbolic link" in str(e.value)
        # A directory above scenarios that is a link inside the root: not read either
        (root / "other" / "scenarios").mkdir(parents=True)
        (root / "other" / "scenarios" / "a.yaml").write_text("vehicle_sil_scenario: 2\n")
        (root / "other" / "sim.yaml").write_text("vehicle_sil_simulation: 3\n")
        os.symlink(root / "other", root / "linked")
        linked = cfg.resolve("linked/sim.yaml")  # a configuration may be reached through a link in the root
        assert list_scenarios(cfg, linked)[1:] == (False, [], False)
        with pytest.raises(PathRejected):
            resolve_scenario(cfg, linked, "linked/scenarios/a.yaml")


def test_the_scenario_of_a_request_file_is_from_the_directory_of_the_configuration_file() -> None:
    assert relative_to_config(ConfigFile("simulation.yaml", Path("/r/simulation.yaml")),
                              "scenarios/a.yaml") == "scenarios/a.yaml"
    assert relative_to_config(ConfigFile("a/b/sim.yaml", Path("/r/a/b/sim.yaml")),
                              "a/b/scenarios/-x.yaml") == "scenarios/-x.yaml"


def test_resolve_scenario_and_list_without_titles_skip_reading_scenario_files(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch,
) -> None:
    """A6: list_scenarios_detailed(read_titles=False) and resolve_scenario() do not open scenario files for titles."""
    from vehicle_sil_gui import scenarios as scenarios_mod

    root = tmp_path / "root"
    (root / "bench" / "scenarios").mkdir(parents=True)
    (root / "bench" / "sim.yaml").write_text("vehicle_sil_simulation: 3\n", encoding="utf-8")
    (root / "bench" / "scenarios" / "a.yaml").write_text("vehicle_sil_scenario: 2\nname: alpha\n", encoding="utf-8")
    (root / "bench" / "scenarios" / "b.yaml").write_text("vehicle_sil_scenario: 2\nname: beta\n", encoding="utf-8")
    cfg = ConfigRoot(root)
    config = cfg.resolve("bench/sim.yaml")

    def forbid_title(_path: Path) -> str | None:
        raise AssertionError("scenario_title must not be called when read_titles=False")

    with monkeypatch.context() as mp:
        mp.setattr(scenarios_mod, "scenario_title", forbid_title)
        _, _, _, found, files, truncated = scenarios_mod.list_scenarios_detailed(cfg, config, read_titles=False)
        assert (found, truncated) == (True, False)
        assert [(f["path"], f["title"]) for f in files] == [
            ("bench/scenarios/a.yaml", None),
            ("bench/scenarios/b.yaml", None),
        ]
        assert resolve_scenario(cfg, config, "bench/scenarios/b.yaml") == "bench/scenarios/b.yaml"
        with pytest.raises(PathRejected) as exc:
            resolve_scenario(cfg, config, "bench/scenarios/missing.yaml")
        assert exc.value.code == "scenario-not-listed"

    # Default read_titles=True still extracts titles.
    _, _, _, _, titled, _ = scenarios_mod.list_scenarios_detailed(cfg, config)
    assert [(f["path"], f["title"]) for f in titled] == [
        ("bench/scenarios/a.yaml", "alpha"),
        ("bench/scenarios/b.yaml", "beta"),
    ]


def test_the_listing_and_a_check_with_a_scenario(tmp_path: Path) -> None:
    async def talk(c: Client) -> None:
        status, body = await c.get("api/scenarios?file=simulation.yaml")
        assert status == 200 and body["directory"] == "scenarios" and body["found"] is True
        assert [f["path"] for f in body["scenarios"]] == [FAIL, PASS]
        status, body = await c.get("api/scenarios?file=../x.yaml")
        assert (status, body["error"]["code"]) == (400, "outside-root")
        status, body = await c.post("api/check", {"file": "simulation.yaml", "scenario": PASS})
        assert status == 200 and body["scenario"] == PASS
        assert body["check"]["scenario"] == {"file": PASS, "name": "throttle up", "steps": 3, "inputs": [], "lines": [],
                                             "end_ms": None}
        status, body = await c.post("api/check", {"file": "simulation.yaml", "scenario": "simulation.yaml"})
        assert (status, body["error"]["code"]) == (400, "scenario-not-listed")
        assert "GET api/scenarios?file=simulation.yaml" in body["error"]["message"]
        # The launcher refuses a scenario that starts paused (the check says it): the run is not started
        status, body = await c.post("api/run", {"file": "simulation.yaml", "scenario": PASS, "start_paused": True})
        assert (status, body["error"]["code"]) == (422, "check-failed"), body
        assert body["error"]["detail"]["result"] == "usage" and body["error"]["detail"]["findings"][0]["code"] == "usage"
        status, body = await c.get("api/session")
        assert body["session"] is None
    run_stub_gui(talk, tmp_path)


# ---------------------------------------------------------------- runs


@pytest.mark.parametrize("scenario, outcome", [(PASS, "passed"), (FAIL, "failed")])
def test_a_run_with_a_scenario_keeps_its_steps_in_the_summary(tmp_path: Path, scenario: str, outcome: str) -> None:
    async def talk(c: Client) -> None:
        ws = await c.ws()
        await ws.until(is_synced)
        status, body = await c.post("api/run", {"file": "simulation.yaml", "scenario": scenario})
        assert status == 200 and body["run_id"], body
        got = await ws.until(is_ended)
        first_sess = next(m["session"] for m in got if m["type"] == "session")
        assert first_sess["scenario"]["file"] == scenario
        assert any(is_step("running", 1)(m) for m in got)
        _, body = await c.get("api/session")
        s = body["session"]["scenario"]
        assert (s["status"], s["step_count"], s["steps_omitted"], s["handed_over"]) == (outcome, 3, 0, False)
        assert [step["status"] for step in s["steps"]] == \
            (["passed"] * 3 if outcome == "passed" else ["passed", "failed", "not_run"])
        assert body["session"]["result"]["simulation"] == "ended" and body["session"]["result"]["result"] == outcome
        if outcome == "failed":
            failed = s["steps"][1]
            assert failed["code"] == "scenario-failed" and failed["line"] == 7 and failed["message"]  # the step's line
            assert any(f["code"] == "scenario-failed" and f["file"] == FAIL and f["line"] == 7
                       for f in body["session"]["findings"])
        # A screen opened later has the same from hello
        late = await c.ws()
        hello = (await late.until(lambda m: m["type"] == "hello"))[-1]
        assert hello["session"]["scenario"] == s
        _, rec = await c.get("api/recording")
        assert rec["recording"]["available"] is False and "scenario" in rec["recording"]["reason"]
    run_stub_gui(talk, tmp_path)


def test_with_scenario_control_variables_are_read_and_writes_refused(tmp_path: Path, control_env: dict) -> None:
    # At speed 0.001 the second step (a wait of 500 ms of virtual time) runs for minutes, and the file has no
    # stop_at_ms: the scenario is still running when the write comes, however slow the machine.
    env = {**control_env, "REPLAY_FEATURES": CONTROL_FEATURES}
    async def talk(c: Client) -> None:
        ws = await c.ws()
        await ws.until(is_synced)
        status, started = await c.post("api/run", {"file": "forever.yaml", "scenario": PASS, "speed": 0.001})
        assert status == 200, started
        run_id = started["run_id"]
        await ws.until(is_variables("ready"))
        await ws.send({"type": "watch", "id": 1, "variables": "all", "period_ms": 20})
        await ws.until(lambda m: m["type"] == "values" and m["peers"])
        status, body = await c.post("api/write", {"run_id": run_id, "instance": started["instance"],
                                                  "writes": {"Engine": {"engine.demand": 1}},
                                                  "targets": await c.targets(["Engine"])})
        assert (status, body["error"]["code"]) == (409, "scenario-running")
        assert "scenario" in body["error"]["message"]  # the launcher's own sentence (its allowed.write)
        await c.post("api/stop-session", {"run_id": run_id, "instance": started["instance"], "force": False})
        await ws.until(is_ended)
    run_stub_gui(talk, tmp_path, env=env)


def test_the_time_commands_go_to_the_launcher_while_a_scenario_runs(tmp_path: Path, control_env: dict) -> None:
    """The server's time commands are the launcher's standard input, which a scenario's run takes as any run does
    (docs/scenario.md; only the control server's clients are refused them): pause, a step, a speed, resume."""
    env = {**control_env, "REPLAY_FEATURES": CONTROL_FEATURES}
    async def talk(c: Client) -> None:
        ws = await c.ws()
        await ws.until(is_synced)
        status, started = await c.post("api/run", {"file": "forever.yaml", "scenario": PASS, "speed": 0.001})
        assert status == 200, started
        await ws.until(lambda m: m["type"] == "event" and m["event"]["event"] == "scenario_step"
                       and m["event"]["index"] == 2)
        target = {"run_id": started["run_id"], "instance": started["instance"]}
        for command in ({"command": "pause"}, {"command": "step", "ms": 10}, {"command": "speed", "value": 0.002},
                        {"command": "resume"}):
            status, body = await c.post("api/time", {**command, **target})
            assert status == 200, (command, body)
            got = await ws.until(lambda m: m["type"] == "event" and m["event"]["event"] == "command"
                                 and m["event"]["command"] == command["command"])
            assert got[-1]["event"]["accepted"] is True, got[-1]
        await c.post("api/stop-session", {"run_id": started["run_id"], "instance": started["instance"], "force": False})
        got = await ws.until(is_ended)
        assert got[-1]["session"]["scenario"]["status"] == "incomplete"
    run_stub_gui(talk, tmp_path, env=env)


# ---------------------------------------------------------------- the record of the writes


def test_the_applied_writes_come_back_as_a_scenario(tmp_path: Path, control_env: dict) -> None:
    async def talk(c: Client) -> None:
        _, body = await c.get("api/recording")
        assert body == {"recording": None}
        ws = await c.ws()
        await ws.until(is_synced)
        status, started = await c.post("api/run", {"file": "forever.yaml", "start_paused": True})
        run_id = started["run_id"]
        await ws.until(is_variables("ready"))
        _, body = await c.get("api/recording")
        r = body["recording"]
        assert (r["available"], r["writes"], r["yaml"]) == (True, 0, None) and "no write" in r["reason"]
        target = {"run_id": run_id, "instance": started["instance"]}
        # Before the first step: a parameter (an enum by its name) and an input, applied at 0
        t_all = await c.targets(["Engine", "Dashboard"])
        status, body = await c.post("api/write", {**target, "writes": {
            "Engine": {"engine.mode": "on", "engine.demand": 30}, "Dashboard": {"ecu.connected": False}},
            "targets": t_all})
        assert status == 200, body
        first = body["operation"]
        await c.post("api/time", {"command": "resume", **target})
        await ws.until(lambda m: m["type"] == "operation" and m["seq"] == first and m["done"])
        status, body = await c.post("api/write", {**target,
                                                  "writes": {"Engine": {"engine.demand": 62.5}},
                                                  "targets": {"Engine": t_all["Engine"]}})
        second = body["operation"]
        got = await ws.until(lambda m: m["type"] == "operation" and m["seq"] == second and m["done"])
        applied = got[-1]["peers"]["Engine"]["applied_at_ms"]
        # A write that is refused is not recorded
        status, body = await c.post("api/write", {**target, "writes": {"Engine": {"engine.mode": "off"}},
                                                  "targets": {"Engine": t_all["Engine"]}})
        assert status == 200, body
        refused = body["operation"]
        await ws.until(lambda m: m["type"] == "operation" and m["seq"] == refused and m["done"])
        _, body = await c.get("api/recording")
        r = body["recording"]
        assert (r["available"], r["writes"], r["omitted"], r["steps"], r["end_ms"]) == (True, 4, 0, 2, None), r
        scenario = yaml.safe_load(r["yaml"])
        assert scenario == {"vehicle_sil_scenario": 2, "name": f"recorded from forever.yaml (run {run_id})",
                            "steps": [{"at_ms": 0, "set": {"Engine.engine.mode": "on", "Engine.engine.demand": 30.0,
                                                            "Dashboard.ecu.connected": False}},
                                      {"after_ms": applied, "set": {"Engine.engine.demand": 62.5}}]}
        assert '"on"' in r["yaml"]  # an enum's name is quoted: `on` alone would be a bool in YAML 1.1
        assert all("expect" not in step and "wait_until" not in step and "hold_for_ms" not in step
                   for step in scenario["steps"])
        assert "within_ms:" in r["yaml"] and "timeout_ms:" in r["yaml"]
        await c.post("api/stop-session", {"run_id": run_id, "instance": started["instance"], "force": False})
        got = await ws.until(is_ended)
        end_sim_ms = got[-1]["session"]["result"]["timing"]["sim_ms"]
        _, body = await c.get("api/recording")  # the run that ended last
        r_end = body["recording"]
        assert r_end["state"] == "ended" and r_end["end_ms"] == end_sim_ms
        end_scenario = yaml.safe_load(r_end["yaml"])
        assert end_scenario == {**scenario, "end_ms": end_sim_ms}
        assert all("expect" not in step and "wait_until" not in step and "hold_for_ms" not in step
                   for step in end_scenario["steps"])
    run_stub_gui(talk, tmp_path, env={**control_env, "REPLAY_TICK_MS": "50"})


def test_the_yaml_is_safe_for_any_name_and_value() -> None:
    assert key("Engine.engine.speed") == "Engine.engine.speed"
    for text in ("a: b", "x #y", "1.5", "true", "-x", "{a}", "é.ü", "a\nb", "a\tb", "﻿a", "a b", "'q'",
                 '"dq"', "a\\b", "\x85x", "😀.x", "null", "~", ".inf", "a,b", "[x]", "& *a", "!tag", "%x", "@x"):
        written = key(text)
        if written != text:
            assert written.startswith('"') and all(0x20 <= ord(ch) < 0x7F for ch in written), written
        assert yaml.safe_load(f"{written}: 1") == {text: 1}, text
        assert not re.search(r"\\x", written), written  # the launcher reads \xNN as one byte, not as U+00NN
    assert quoted("°C µs é") == '"\\u00b0C \\u00b5s \\u00e9"'
    with pytest.raises(ValueError):
        quoted("\udc80")
    for value in (0.0, -0.0, 1.0, 62.5, 1e20, 1.5e-7, 1e300, 5e-324, -2.5e-12, 2 ** 63 - 1, -(2 ** 63), 7, 0):
        text = number(value)
        assert yaml.safe_load(f"v: {text}")["v"] == value, text
        if isinstance(value, float):
            assert "." in text.partition("e")[0], text  # a number in YAML 1.1 too
    for bad in (math.nan, math.inf, -math.inf, True, "1"):
        with pytest.raises(ValueError):
            number(bad)
    enums = {("E", "mode"): [{"name": "on", "value": 1}, {"name": "1", "value": 2}, {"name": "x", "value": 3},
                             {"name": "x", "value": 4}]}
    entries = [(0, 1, "E", "mode", 1), (0, 2, "E", "mode", 2), (5, 3, "E", "mode", 3), (5, 4, "E", "real", math.nan),
               (9, 5, "a: b", "c\nd", True), (9, 6, "E", "mode", 4)]
    text, steps, skipped = scenario_yaml(entries, "name: with\nbreak", enums, 0)
    data = yaml.safe_load(text)
    assert (steps, skipped) == (3, 1)
    assert data["name"] == "name: with\nbreak"
    assert data["steps"] == [{"at_ms": 0, "set": {"E.mode": "1"}},  # the last value at one time
                             {"after_ms": 5, "set": {"E.mode": 3}},  # a name that is not unique: the number
                             {"after_ms": 4, "set": {"a: b.c\nd": True, "E.mode": 4}}]
    assert "# Left out: 1 values that a scenario cannot hold" in text
    # Non-zero first step keeps at_ms while step 2+ use relative after_ms deltas so wait steps can be inserted anywhere
    rel_text, rel_steps, _ = scenario_yaml(
        [(100, 1, "Engine", "engine.throttle", 20.0),
         (250, 2, "Engine", "engine.throttle", 50.0),
         (600, 3, "Engine", "engine.throttle", 10.0)],
        "relative", {}, 0, 1000,
    )
    rel_data = yaml.safe_load(rel_text)
    assert rel_steps == 3
    assert rel_data["steps"] == [
        {"at_ms": 100, "set": {"Engine.engine.throttle": 20.0}},
        {"after_ms": 150, "set": {"Engine.engine.throttle": 50.0}},
        {"after_ms": 350, "set": {"Engine.engine.throttle": 10.0}},
    ]
    assert all("at_ms" not in step for step in rel_data["steps"][1:])
    assert all("expect" not in step and "wait_until" not in step and "hold_for_ms" not in step
               for step in rel_data["steps"])
    # Header comment includes uncommentable expect/wait_until examples without auto-generating executable steps
    example_lines = [line[1:] for line in rel_text.splitlines()
                     if line.startswith("#  -") or line.startswith("#    ")]
    parsed_examples = yaml.safe_load("steps:\n" + "\n".join(example_lines) + "\n")["steps"]
    assert len(parsed_examples) == 2
    assert "expect" in parsed_examples[0] and "within_ms" in parsed_examples[0]
    assert "wait_until" in parsed_examples[1] and "timeout_ms" in parsed_examples[1]
    assert "#   - expect:" not in rel_text and "hold_for_ms:" not in rel_text
    # A participant whose name has a '.' cannot be named in a scenario: left out, and said
    text, steps, skipped = scenario_yaml([(0, 1, "Bench.1", "x", 1), (0, 2, "E", "mode", 1)], "n", enums, 0, 40)
    data = yaml.safe_load(text)
    assert (steps, skipped, data["steps"], data["end_ms"]) == (1, 1, [{"at_ms": 0, "set": {"E.mode": "on"}}], 40)
    assert "# Left out: 1 variables of participants whose name has a '.'" in text and "#   Bench.1.x" in text
    assert "end_ms: 40\n" in text
    assert all("expect" not in step and "wait_until" not in step and "hold_for_ms" not in step
               for step in data["steps"])
    # Mid-run (end_ms=None) omits end_ms, while end_ms==last (0) emits end_ms: 0
    mid_text, _, _ = scenario_yaml([(0, 1, "E", "mode", 1)], "n", enums, 0, None)
    assert "# No end_ms recorded: this scenario ends at its last step (0 ms)." in mid_text
    assert "end_ms" not in yaml.safe_load(mid_text)
    zero_text, _, _ = scenario_yaml([(0, 1, "E", "mode", 1)], "n", enums, 0, 0)
    assert yaml.safe_load(zero_text)["end_ms"] == 0

    # Invalid end_ms (< last, < 0, > STEP_MS_MAX, bool) is omitted in scenario_yaml and returned as None in Recording.to_json
    from vehicle_sil_gui.launcher import STEP_MS_MAX
    for bad_end in (200, -1, STEP_MS_MAX + 1, True):
        bad_text, bad_steps, _ = scenario_yaml([(350, 1, "Engine", "engine.throttle", 12.5)], "n", {}, 0, bad_end)
        assert bad_steps == 1
        assert "# No end_ms recorded: this scenario ends at its last step (350 ms)." in bad_text
        assert "end_ms" not in yaml.safe_load(bad_text)
        rec_bad = Recording()
        rec_bad.wrote(1, [("Engine", "engine.throttle", 12.5)],
                      {"seq": 1, "done": True, "peers": {"Engine": {"state": "applied", "applied_at_ms": 350}}})
        out_bad = rec_bad.to_json("1", "s.yaml", "ended", {}, bad_end)
        assert out_bad["end_ms"] is None
        assert "end_ms" not in yaml.safe_load(out_bad["yaml"])

    # Skipped entries (e.g., dotted participant) do not constrain end_ms; empty/all-skipped keeps valid end_ms only
    rec_dotted = Recording()
    rec_dotted.wrote(1, [("E", "x", 1), ("Bad.Peer", "y", 2)], {
        "seq": 1, "done": True,
        "peers": {
            "E": {"state": "applied", "applied_at_ms": 100},
            "Bad.Peer": {"state": "applied", "applied_at_ms": 500},
        },
    })
    out_dotted = rec_dotted.to_json("1", "s.yaml", "ended", {}, 200)
    assert out_dotted["end_ms"] == 200 and yaml.safe_load(out_dotted["yaml"])["end_ms"] == 200
    assert Recording().to_json("1", "s.yaml", "ended", {}, 500)["end_ms"] == 500
    assert Recording().to_json("1", "s.yaml", "ended", {}, STEP_MS_MAX + 1)["end_ms"] is None


def test_the_example_of_the_docs_is_what_the_server_writes() -> None:
    text, _, _ = scenario_yaml([(0, 1, "Engine", "engine.throttle", 40.0), (350, 2, "Engine", "engine.throttle", 12.5)],
                               "recorded from simulation.yaml (run 3)", {}, 0, 1000)
    for page in manual_pages("docs/gui.md"):
        name = page.relative_to(REPOSITORY).as_posix()
        # The example is the YAML block that begins as the scenarios the server writes do.
        blocks = page.read_text(encoding="utf-8").split("```yaml\n")[1:]
        block = next((b.split("```", 1)[0] for b in blocks if b.startswith("# Written by vehicle-sil-gui:")), None)
        assert block == text, f"{name}: write the example (```yaml, # Written by vehicle-sil-gui: ...) as " \
                              "scenario_yaml writes it"


def test_the_record_is_bounded_and_waits_for_late_results() -> None:
    r = Recording()
    r.on_operation({"seq": 1, "done": True, "peers": {"E": {"state": "applied", "applied_at_ms": 0}}})
    assert r.entries == []  # not a write of this server
    r.wrote(1, [("E", "a", 1)], {"seq": 1, "done": True, "peers": {"E": {"state": "applied", "applied_at_ms": 10}}})
    r.wrote(2, [("E", "a", 2), ("F", "b", True)], None)
    r.on_operation({"seq": 2, "done": False, "peers": {"E": {"state": "applied", "applied_at_ms": 20},
                                                       "F": {"state": "queued", "applied_at_ms": None}}})
    r.on_operation({"seq": 2, "done": True, "peers": {"E": {"state": "applied", "applied_at_ms": 20},
                                                      "F": {"state": "late", "applied_at_ms": None}}})
    assert [(e[0], e[2], e[3], e[4]) for e in r.entries] == [(10, "E", "a", 1), (20, "E", "a", 2)]
    # Fill remaining slots up to MAX_WRITES using distinct applied times, then overflow by 2
    for idx in range(recording.MAX_WRITES):
        seq = 3 + idx
        at_ms = 100 + idx
        r.wrote(seq, [("E", "a", seq)], {"seq": seq, "done": True,
                                         "peers": {"E": {"state": "applied", "applied_at_ms": at_ms}}})
    assert len(r.entries) == recording.MAX_WRITES and r.omitted == 2
    out = r.to_json(1, "s.yaml", "running", {})
    assert out["writes"] == recording.MAX_WRITES and out["omitted"] == 2
    assert "# 2 more applied writes are not here: the record keeps at most 2000." in out["yaml"]
    loaded = yaml.safe_load(out["yaml"])
    assert sum(len(step["set"]) for step in loaded["steps"]) == out["writes"]


def test_recording_matches_agent_apply_priority_independent_of_arrival_order() -> None:
    """G22: Recording resolves same-(applied_at_ms, peer, name) writes by Agent priority
    (requested_at_ms or applied_at_ms, seq, write_order) regardless of notification order."""
    # 1. Concrete bug: req1 (at_ms=9 -> 10) then req2 (at_ms=1 -> 20), both applied at 10 ms -> Agent final value is 10
    def _run_arrival_order(order: str) -> dict:
        r = Recording()
        op1 = {"seq": 1, "done": True, "peers": {"Engine": {"state": "applied", "applied_at_ms": 10}}}
        op2 = {"seq": 2, "done": True, "peers": {"Engine": {"state": "applied", "applied_at_ms": 10}}}
        if order == "bulk_forward":
            r.wrote(1, [("Engine", "throttle", 10.0), ("Engine", "flag", True)], None, requested_at_ms=9)
            r.wrote(2, [("Engine", "throttle", 20.0), ("Engine", "aux", 2)], None, requested_at_ms=1)
            for op in (op1, op2):
                r.on_operation(op)
        elif order == "bulk_reversed":
            r.wrote(1, [("Engine", "throttle", 10.0), ("Engine", "flag", True)], None, requested_at_ms=9)
            r.wrote(2, [("Engine", "throttle", 20.0), ("Engine", "aux", 2)], None, requested_at_ms=1)
            for op in (op2, op1):
                r.on_operation(op)
        elif order == "split_partial":
            r.wrote(1, [("Engine", "throttle", 10.0), ("Engine", "flag", True)], None, requested_at_ms=9)
            r.wrote(2, [("Engine", "throttle", 20.0), ("Engine", "aux", 2)], None, requested_at_ms=1)
            r.on_operation({"seq": 2, "done": False, "peers": {"Engine": {"state": "queued", "applied_at_ms": None}}})
            r.on_operation({"seq": 2, "done": False, "peers": {"Engine": {"state": "applied", "applied_at_ms": 10}}})
            r.on_operation(op1)
            r.on_operation(op2)
        elif order == "wrote_reversed_already_done":
            r.wrote(2, [("Engine", "throttle", 20.0), ("Engine", "aux", 2)], op2, requested_at_ms=1)
            r.wrote(1, [("Engine", "throttle", 10.0), ("Engine", "flag", True)], op1, requested_at_ms=9)
        else:
            raise AssertionError(order)
        return r.to_json("1", "sim.yaml", "ended", {}, 50)

    baseline = _run_arrival_order("bulk_forward")
    for mode in ("bulk_reversed", "split_partial", "wrote_reversed_already_done"):
        got = _run_arrival_order(mode)
        assert got == baseline, (mode, got, baseline)
    assert (baseline["writes"], baseline["omitted"], baseline["steps"]) == (3, 0, 1)
    doc = yaml.safe_load(baseline["yaml"])
    assert doc["steps"] == [{"at_ms": 10, "set": {"Engine.aux": 2, "Engine.throttle": 10.0, "Engine.flag": True}}]
    assert list(doc["steps"][0]["set"].keys()) == ["Engine.aux", "Engine.throttle", "Engine.flag"]

    # 2. Same requested_at_ms tie-breaks by seq (even under reversed notification order)
    r_seq = Recording()
    r_seq.wrote(1, [("E", "x", 10)], None, requested_at_ms=5)
    r_seq.wrote(2, [("E", "x", 20)], None, requested_at_ms=5)
    r_seq.on_operation({"seq": 2, "done": True, "peers": {"E": {"state": "applied", "applied_at_ms": 10}}})
    r_seq.on_operation({"seq": 1, "done": True, "peers": {"E": {"state": "applied", "applied_at_ms": 10}}})
    out_seq = r_seq.to_json("1", "s.yaml", "ended", {})
    assert (out_seq["writes"], out_seq["omitted"], out_seq["steps"]) == (1, 0, 1)
    assert yaml.safe_load(out_seq["yaml"])["steps"] == [{"at_ms": 10, "set": {"E.x": 20}}]

    # 3. Write order within the same request (later write wins, preserving final relative order)
    r_intra = Recording()
    r_intra.wrote(
        1,
        [("E", "a", 10), ("E", "b", 1), ("E", "a", 20)],
        {"seq": 1, "done": True, "peers": {"E": {"state": "applied", "applied_at_ms": 10}}},
        requested_at_ms=4,
    )
    out_intra = r_intra.to_json("1", "s.yaml", "ended", {})
    assert (out_intra["writes"], out_intra["omitted"], out_intra["steps"]) == (2, 0, 1)
    intra_step = yaml.safe_load(out_intra["yaml"])["steps"][0]
    assert intra_step == {"at_ms": 10, "set": {"E.b": 1, "E.a": 20}}
    assert list(intra_step["set"].keys()) == ["E.b", "E.a"]

    # 4. Omitted requested time (at_ms=None) uses actual applied_at_ms (matching Agent command.at.value_or(now))
    r_none = Recording()
    # seq=1 (at_ms=None -> effective 10) vs seq=2 (at_ms=9 -> effective 9): seq=1 wins
    r_none.wrote(1, [("E", "v1", 100)], None, requested_at_ms=None)
    r_none.wrote(2, [("E", "v1", 200)], None, requested_at_ms=9)
    # seq=3 (at_ms=10 -> effective 10) vs seq=4 (at_ms=None -> effective 10): seq=4 wins
    r_none.wrote(3, [("E", "v2", 300)], None, requested_at_ms=10)
    r_none.wrote(4, [("E", "v2", 400)], None, requested_at_ms=None)
    # seq=5 (at_ms=None -> effective 10) vs seq=6 (at_ms=10 -> effective 10): seq=6 wins
    r_none.wrote(5, [("E", "v3", 500)], None, requested_at_ms=None)
    r_none.wrote(6, [("E", "v3", 600)], None, requested_at_ms=10)
    for seq in (6, 4, 2, 5, 3, 1):
        r_none.on_operation({"seq": seq, "done": True, "peers": {"E": {"state": "applied", "applied_at_ms": 10}}})
    out_none = r_none.to_json("1", "s.yaml", "ended", {})
    assert (out_none["writes"], out_none["omitted"], out_none["steps"]) == (3, 0, 1)
    assert yaml.safe_load(out_none["yaml"])["steps"] == [
        {"at_ms": 10, "set": {"E.v1": 100, "E.v2": 400, "E.v3": 600}},
    ]

    # 5. Late policy: apply_next (state="applied", late=True) sorts by requested_at_ms;
    #    reject (state="late") is never recorded and never overwrites applied writes.
    r_late = Recording()
    r_late.wrote(1, [("E", "x", 10)], None, requested_at_ms=15)
    r_late.wrote(2, [("E", "x", 20), ("E", "y", 25)], None, requested_at_ms=5)
    r_late.wrote(3, [("E", "x", 99)], None, requested_at_ms=19)
    r_late.on_operation({"seq": 2, "done": True, "peers": {"E": {"state": "applied", "applied_at_ms": 20, "late": True}}})
    r_late.on_operation({"seq": 1, "done": True, "peers": {"E": {"state": "applied", "applied_at_ms": 20, "late": False}}})
    r_late.on_operation({"seq": 3, "done": True, "peers": {"E": {"state": "late", "applied_at_ms": None, "late": True}}})
    out_late = r_late.to_json("1", "s.yaml", "ended", {})
    assert (out_late["writes"], out_late["omitted"], out_late["steps"]) == (2, 0, 1)
    assert yaml.safe_load(out_late["yaml"])["steps"] == [{"at_ms": 20, "set": {"E.y": 25, "E.x": 10}}]

    # 6. Multiple ECUs with mixed periods + different inputs + different actual applied times
    r_multi = Recording()
    r_multi.wrote(1, [("Engine", "a", 10), ("Dashboard", "a", 100)], None, requested_at_ms=9)
    r_multi.wrote(2, [("Engine", "a", 20), ("Dashboard", "a", 200)], None, requested_at_ms=1)
    r_multi.wrote(3, [("Engine", "a", 30), ("Engine", "b", 40)], None, requested_at_ms=12)
    # Dashboard (5 ms period) applies req2 at 5 ms and req1 at 10 ms; Engine (10 ms period) applies both at 10 ms
    r_multi.on_operation({"seq": 2, "done": False, "peers": {
        "Dashboard": {"state": "applied", "applied_at_ms": 5},
        "Engine": {"state": "queued", "applied_at_ms": None},
    }})
    r_multi.on_operation({"seq": 2, "done": True, "peers": {
        "Dashboard": {"state": "applied", "applied_at_ms": 5},
        "Engine": {"state": "applied", "applied_at_ms": 10},
    }})
    r_multi.on_operation({"seq": 1, "done": True, "peers": {
        "Dashboard": {"state": "applied", "applied_at_ms": 10},
        "Engine": {"state": "applied", "applied_at_ms": 10},
    }})
    r_multi.on_operation({"seq": 3, "done": True, "peers": {
        "Engine": {"state": "applied", "applied_at_ms": 20},
    }})
    out_multi = r_multi.to_json("1", "s.yaml", "ended", {})
    assert (out_multi["writes"], out_multi["omitted"], out_multi["steps"]) == (5, 0, 3)
    assert yaml.safe_load(out_multi["yaml"])["steps"] == [
        {"at_ms": 5, "set": {"Dashboard.a": 200}},
        {"after_ms": 5, "set": {"Engine.a": 10, "Dashboard.a": 100}},
        {"after_ms": 10, "set": {"Engine.a": 30, "Engine.b": 40}},
    ]


def test_recording_max_writes_updates_existing_entry_and_preserves_x3_unconfirmed_contract() -> None:
    """G22: Updating an existing (applied_at_ms, peer, name) at/near MAX_WRITES stays consistent with
    writes/omitted/YAML; X3 cancelled and unknown applied_writes are never recorded as applied."""
    # 1. Updating existing entry at MAX_WRITES (before and after omitted > 0)
    r = Recording()
    for i in range(recording.MAX_WRITES):
        r.wrote(
            i + 1,
            [("E", "v", i)],
            {"seq": i + 1, "done": True, "peers": {"E": {"state": "applied", "applied_at_ms": i * 10}}},
            requested_at_ms=i * 10,
        )
    assert len(r.entries) == recording.MAX_WRITES and r.omitted == 0

    # Higher priority update to existing slot (at_ms=10, "E", "v") at MAX_WRITES succeeds with omitted == 0
    r.wrote(
        recording.MAX_WRITES + 1,
        [("E", "v", 9999)],
        {"seq": recording.MAX_WRITES + 1, "done": True, "peers": {"E": {"state": "applied", "applied_at_ms": 10}}},
        requested_at_ms=10,
    )
    assert len(r.entries) == recording.MAX_WRITES and r.omitted == 0

    # Lower priority write to existing slot (at_ms=10, "E", "v") at MAX_WRITES keeps 9999 with omitted == 0
    r.wrote(
        recording.MAX_WRITES + 2,
        [("E", "v", 1111)],
        {"seq": recording.MAX_WRITES + 2, "done": True, "peers": {"E": {"state": "applied", "applied_at_ms": 10}}},
        requested_at_ms=5,
    )
    assert len(r.entries) == recording.MAX_WRITES and r.omitted == 0

    # New distinct slot overflows -> omitted == 1
    r.wrote(
        recording.MAX_WRITES + 3,
        [("E", "extra", 1)],
        {"seq": recording.MAX_WRITES + 3, "done": True, "peers": {"E": {"state": "applied", "applied_at_ms": 10}}},
        requested_at_ms=10,
    )
    assert len(r.entries) == recording.MAX_WRITES and r.omitted == 1

    # Updating existing slot again while omitted == 1 still updates value without changing omitted
    r.wrote(
        recording.MAX_WRITES + 4,
        [("E", "v", 8888)],
        {"seq": recording.MAX_WRITES + 4, "done": True, "peers": {"E": {"state": "applied", "applied_at_ms": 10}}},
        requested_at_ms=10,
    )
    out = r.to_json("1", "s.yaml", "ended", {})
    assert (out["writes"], out["omitted"], out["steps"]) == (recording.MAX_WRITES, 1, recording.MAX_WRITES)
    doc = yaml.safe_load(out["yaml"])
    assert len(doc["steps"]) == out["steps"]
    assert sum(len(step["set"]) for step in doc["steps"]) == out["writes"]
    # Step index 1 is at 10 ms (0 ms + after_ms 10)
    assert doc["steps"][1] == {"after_ms": 10, "set": {"E.v": 8888}}

    # 2. X3 contract: cancelled / rejected / unknown / invalid / busy / late (including unknown applied_writes=None
    #    or partial applied_writes=1) are NEVER treated as confirmed applied.
    r_x3 = Recording()
    r_x3.wrote(
        1,
        [("Engine", "throttle", 42.0)],
        {"seq": 1, "done": True, "peers": {"Engine": {"state": "applied", "applied_at_ms": 10, "applied_writes": 1}}},
        requested_at_ms=10,
    )
    for idx, (state, applied_writes, at_ms) in enumerate((
        ("cancelled", None, None),
        ("cancelled", 0, None),
        ("cancelled", 1, None),
        ("cancelled", None, 10),
        ("rejected", None, None),
        ("rejected", 1, None),
        ("unknown", None, None),
        ("invalid", 0, None),
        ("busy", 0, None),
        ("late", 0, None),
    ), start=2):
        r_x3.wrote(
            idx,
            [("Engine", "throttle", float(idx * 100)), ("Engine", "other", float(idx))],
            {"seq": idx, "done": True, "peers": {"Engine": {
                "state": state, "applied_at_ms": at_ms, "applied_writes": applied_writes,
            }}},
            requested_at_ms=10,
        )
    # Multi-peer mixed operation: Engine cancelled (applied_writes=None) while Brake applies at 20 ms
    r_x3.wrote(100, [("Engine", "throttle", 777.0), ("Brake", "pressure", 5.5)], None, requested_at_ms=15)
    r_x3.on_operation({"seq": 100, "done": False, "peers": {
        "Engine": {"state": "cancelled", "applied_at_ms": None, "applied_writes": None},
        "Brake": {"state": "queued", "applied_at_ms": None, "applied_writes": None},
    }})
    r_x3.on_operation({"seq": 100, "done": True, "peers": {
        "Engine": {"state": "cancelled", "applied_at_ms": None, "applied_writes": None},
        "Brake": {"state": "applied", "applied_at_ms": 20, "applied_writes": 1},
    }})
    out_x3 = r_x3.to_json("1", "s.yaml", "ended", {})
    assert (out_x3["writes"], out_x3["omitted"], out_x3["steps"]) == (2, 0, 2)
    assert yaml.safe_load(out_x3["yaml"])["steps"] == [
        {"at_ms": 10, "set": {"Engine.throttle": 42.0}},
        {"after_ms": 10, "set": {"Brake.pressure": 5.5}},
    ]


async def _await_applied_operation(ws, *, run_id: str, seq: int, peer: str, applied_at_ms: int) -> dict:
    """Waits for the spontaneous same-run_id/same-seq done notification and verifies peer application time."""
    def _is_done(m: dict) -> bool:
        return (
            m.get("type") == "operation"
            and m.get("run_id") == run_id
            and m.get("seq") == seq
            and m.get("done") is True
        )

    if not any(_is_done(m) for m in ws.received):
        await ws.until(_is_done)
    msg = next(m for m in reversed(ws.received) if _is_done(m))
    peer_res = msg["peers"][peer]
    assert peer_res["state"] == "applied", msg
    assert peer_res["applied_at_ms"] == applied_at_ms, msg
    return msg


def test_recording_api_write_and_step_and_read_forward_requested_at_ms(tmp_path: Path, control_env: dict) -> None:
    """G22 end-to-end: POST /api/write and POST /api/step-and-read both forward requested at_ms to Recording."""
    async def talk(c: Client) -> None:
        ws = await c.ws()
        await ws.until(is_synced)
        status, started = await c.post("api/run", {"file": "forever.yaml", "start_paused": True})
        assert status == 200, started
        run_id, inst = started["run_id"], started["instance"]
        target = {"run_id": run_id, "instance": inst}
        await ws.until(is_variables("ready"))
        await ws.until_stands(0)
        # Step 100 ms so last_step is 100 ms; next 100 ms step applies at 200 ms.
        st_s1, s1 = await c.post("api/time", {"command": "step", "ms": 100, **target})
        assert st_s1 == 200, s1
        await ws.until_stands(100)
        # Reversed requested times via POST /api/write: at_ms=190 (val=10.0) then at_ms=110 (val=20.0)
        t_eng = await c.targets(["Engine"])
        st1, w1 = await c.post("api/write", {**target, "at_ms": 190, "writes": {"Engine": {"engine.demand": 10}}, "targets": t_eng})
        st2, w2 = await c.post("api/write", {**target, "at_ms": 110, "writes": {"Engine": {"engine.demand": 20}}, "targets": t_eng})
        assert (st1, st2) == (200, 200), (w1, w2)
        st_s2, s2 = await c.post("api/time", {"command": "step", "ms": 100, **target})
        assert st_s2 == 200, s2
        await _await_applied_operation(ws, run_id=run_id, seq=w1["operation"], peer="Engine", applied_at_ms=200)
        await _await_applied_operation(ws, run_id=run_id, seq=w2["operation"], peer="Engine", applied_at_ms=200)
        await ws.until_stands(200)
        # Now stage at_ms=290 (val=30.0) via POST /api/write and step-and-read with at_ms=210 (val=40.0)
        st3, w3 = await c.post("api/write", {**target, "at_ms": 290, "writes": {"Engine": {"engine.demand": 30}}, "targets": t_eng})
        assert st3 == 200, w3
        st4, sr = await c.post(f"api/runs/{run_id}/step-and-read", {
            "instance": inst, "step_ms": 100, "at_ms": 210, "writes": {"Engine": {"engine.demand": 40}}, "targets": t_eng,
        })
        assert st4 == 200, sr
        assert sr["status"] == "ok" and sr["all_writes_applied"] is True, sr
        assert sr["writes"]["Engine"]["engine.demand"]["status"] == "applied", sr
        assert sr["writes"]["Engine"]["engine.demand"]["applied_at_ms"] == 300, sr
        assert sr["operation"]["done"] is True, sr
        # step-and-read reconciles only its own write (and an explicit staged_operation_seq); keep w3 unstaged
        # and await its spontaneous Watch-driven applied completion before reading GET /api/recording.
        await _await_applied_operation(ws, run_id=run_id, seq=w3["operation"], peer="Engine", applied_at_ms=300)
        _, rec_body = await c.get("api/recording")
        rec = rec_body["recording"]
        assert (rec["writes"], rec["omitted"], rec["steps"]) == (2, 0, 2), rec
        doc = yaml.safe_load(rec["yaml"])
        assert doc["steps"] == [
            {"at_ms": 200, "set": {"Engine.engine.demand": 10.0}},
            {"after_ms": 100, "set": {"Engine.engine.demand": 30.0}},
        ]
        await c.post("api/stop-session", {"run_id": run_id, "instance": inst, "force": False})
        await ws.until(is_ended)
        await ws.close()
    run_stub_gui(talk, tmp_path, env={**control_env, "REPLAY_TICK_MS": "100"})


@pytest.mark.parametrize("arrival_order", ["step_write_first", "prior_write_first"])
def test_recording_preserves_requested_at_ms_precedence_across_operation_arrival_orders(arrival_order: str) -> None:
    """Variables.on_operations -> Recording.on_operation resolves 290 ms (30.0) over 210 ms (40.0) at 300 ms
    regardless of whether step-and-read's write or the prior write notifies first."""
    from vehicle_sil_gui.source import OperationInfo, TargetInfo
    from vehicle_sil_gui.variables import READY, Variables

    rec = Recording()
    emitted: list[dict] = []

    def emit(messages: list[dict]) -> None:
        emitted.extend(messages)
        for m in messages:
            if m.get("type") == "operation":
                rec.on_operation(m)

    v = Variables("run-order", emit)
    v.state = READY
    rec.wrote(1, [("Engine", "engine.demand", 30.0)], None, requested_at_ms=290)
    rec.wrote(2, [("Engine", "engine.demand", 40.0)], None, requested_at_ms=210)
    op_prior = OperationInfo(1, True, [TargetInfo("Engine", "applied", applied_at_ns=300_000_000, applied_writes=1)])
    op_step = OperationInfo(2, True, [TargetInfo("Engine", "applied", applied_at_ns=300_000_000, applied_writes=1)])
    ordered = (op_step, op_prior) if arrival_order == "step_write_first" else (op_prior, op_step)
    for op in ordered:
        v.on_operations([op])

    op_msgs = {m["seq"]: m for m in emitted if m.get("type") == "operation" and m.get("done")}
    assert set(op_msgs) == {1, 2}
    for seq in (1, 2):
        assert op_msgs[seq]["run_id"] == "run-order"
        assert op_msgs[seq]["peers"]["Engine"]["state"] == "applied"
        assert op_msgs[seq]["peers"]["Engine"]["applied_at_ms"] == 300
    out = rec.to_json("run-order", "forever.yaml", "running", {})
    assert (out["writes"], out["omitted"], out["steps"]) == (1, 0, 1), out
    assert yaml.safe_load(out["yaml"])["steps"] == [{"at_ms": 300, "set": {"Engine.engine.demand": 30.0}}]


def test_recording_large_result_preserves_end_ms_and_not_started_omits_it(tmp_path: Path, control_env: dict) -> None:
    (tmp_path / "big").mkdir()
    (tmp_path / "ns").mkdir()
    # 1. Large result (> Limits.object_bytes) still preserves result.timing.sim_ms as recording end_ms
    async def talk_big(c: Client) -> None:
        ws = await c.ws()
        await ws.until(is_synced)
        status, started = await c.post("api/run", {"file": "simulation.yaml", "start_paused": True, "stop_at_ms": 200})
        assert status == 200, started
        run_id = started["run_id"]
        inst = started["instance"]
        await ws.until(is_variables("ready"))
        status, w = await c.post("api/write", {"run_id": run_id, "instance": inst, "writes": {"Engine": {"engine.demand": 25}}, "targets": await c.targets(["Engine"])})
        assert status == 200, w
        await c.post("api/time", {"command": "resume", "run_id": run_id, "instance": inst})
        got = await ws.until(is_ended)
        assert any(m["type"] == "error" and m["code"] == "kept-limit" for m in got)
        _, rec = await c.get("api/recording")
        r = rec["recording"]
        assert r["state"] == "ended" and r["end_ms"] == 200, r
        assert yaml.safe_load(r["yaml"])["end_ms"] == 200
    run_stub_gui(talk_big, tmp_path / "big", env={**control_env, "REPLAY_FAULT": "large-result"})

    # 2. Run stopped while simulation == "not_started" (waiting for manual participant) leaves end_ms None
    async def talk_ns(c: Client) -> None:
        ws = await c.ws()
        await ws.until(is_synced)
        status, started = await c.post("api/run", {"file": "simulation.yaml", "manual": ["Engine"]})
        assert status == 200, started
        if not any(m["type"] == "event" and m["event"]["event"] == "phase"
                   and m["event"]["phase"] == "waiting" for m in ws.received):
            await ws.until(lambda m: m["type"] == "event" and m["event"]["event"] == "phase"
                           and m["event"]["phase"] == "waiting")
        await c.post("api/stop-session", {"run_id": started["run_id"], "instance": started["instance"], "force": False})
        got = await ws.until(is_ended)
        assert got[-1]["session"]["result"]["simulation"] == "not_started"
        _, rec = await c.get("api/recording")
        assert rec["recording"]["end_ms"] is None
    run_stub_gui(talk_ns, tmp_path / "ns", env=control_env)


def test_after_scenario_validation_and_handover_lifecycle(tmp_path: Path, control_env: dict) -> None:
    (tmp_path / "ho").mkdir()
    # Handover lifecycle + request validation + negative invariants
    env = {**control_env, "REPLAY_FEATURES": CONTROL_FEATURES}
    async def talk(c: Client) -> None:
        # Invalid combinations rejected before starting
        for endpoint in ("api/run", "api/check"):
            for bad_body in (
                {"file": "simulation.yaml", "after_scenario": "pause"},
                {"file": "simulation.yaml", "scenario": PASS, "after_scenario": "pause", "stop_at_ms": 500},
                {"file": "simulation.yaml", "scenario": PASS, "after_scenario": "hold"},
                {"file": "simulation.yaml", "scenario": PASS, "after_scenario": None},
            ):
                st, body = await c.post(endpoint, bad_body)
                assert (st, body["error"]["code"]) == (400, "invalid-field"), (endpoint, bad_body, st, body)
        st_txt, body_txt = await c.post("api/check", {"file": "simulation.yaml", "text": "x", "after_scenario": "pause"})
        assert (st_txt, body_txt["error"]["code"]) == (400, "invalid-field"), body_txt

        ws = await c.ws()
        await ws.until(is_synced)

        # A. Handover run with speed="max"
        st, started = await c.post("api/run", {
            "file": "simulation.yaml", "scenario": PASS, "after_scenario": "pause", "speed": "max",
        })
        assert st == 200, started
        sid, inst = started["run_id"], started["instance"]
        await ws.until(is_variables("ready"))
        ho_pred = lambda m: (
            m["type"] == "event" and m["event"]["event"] == "state" and m["event"].get("handed_over") is True
        )
        if not any(ho_pred(m) for m in ws.received):
            await ws.until(ho_pred)
        ho_state = next(m["event"] for m in reversed(ws.received) if ho_pred(m))
        assert ho_state["paused"] is True and ho_state["paused_at_ms"] == 1000
        assert ho_state["scenario"] is True and ho_state["scenario_over_at_ms"] == 1000
        assert ho_state["allowed"]["write"]["ok"] is True

        _, sess_body = await c.get("api/session")
        sc = sess_body["session"]["scenario"]
        assert sc["handed_over"] is True and sc["status"] == "passed" and sc["over_at_ms"] == 1000

        # Holds at speed="max" without advancing: round-trip a pause command to prove the
        # launcher loop processed input without advancing virtual time.
        st_p, _ = await c.post("api/time", {"command": "pause", "id": 99, "run_id": sid, "instance": inst})
        assert st_p == 200
        await ws.until(lambda m: m["type"] == "event" and m["event"]["event"] == "command" and m["event"].get("id") == 99)
        _, sess_held = await c.get("api/session")
        assert sess_held["session"]["time"]["sim_ms"] == 1000
        assert sess_held["session"]["launcher_state"]["paused"] is True

        # Manual write + step while handed over
        before_step = len(ws.received)
        st_w, w_body = await c.post("api/write", {"run_id": sid, "instance": inst, "writes": {"Engine": {"engine.demand": 75}}, "targets": await c.targets(["Engine"])})
        assert st_w == 200, w_body
        queued_pred = lambda m: m["type"] == "operation" and m["seq"] == w_body["operation"] and m["state"] == "queued"
        if not any(queued_pred(m) for m in ws.received[before_step:]):
            await ws.until(queued_pred)
        st_step, _ = await c.post("api/time", {"command": "step", "ms": 100, "run_id": sid, "instance": inst})
        assert st_step == 200
        done_pred = lambda m: m["type"] == "operation" and m["seq"] == w_body["operation"] and m["done"]
        if not any(done_pred(m) for m in ws.received[before_step:]):
            await ws.until(done_pred)
        step_time_pred = lambda m: m["type"] == "event" and m["event"]["event"] == "time" and m["event"]["sim_ms"] == 1100
        if not any(step_time_pred(m) for m in ws.received[before_step:]):
            await ws.until(step_time_pred)

        await c.post("api/stop-session", {"run_id": sid, "instance": inst, "force": False})
        got_end = await ws.until(is_ended)
        end_sc = got_end[-1]["session"]["scenario"]
        assert end_sc["handed_over"] is True and end_sc["status"] == "passed"

        # B. Negative cases: normal stop, failed scenario, incomplete stop all keep handed_over False
        for run_body, stop_early, expected_status in (
            ({"file": "simulation.yaml", "scenario": PASS, "after_scenario": "stop"}, False, "passed"),
            ({"file": "simulation.yaml", "scenario": FAIL, "after_scenario": "pause"}, False, "failed"),
            ({"file": "forever.yaml", "scenario": PASS, "after_scenario": "pause", "speed": 0.001}, True, "incomplete"),
        ):
            before_len = len(ws.received)
            st_n, s_n = await c.post("api/run", run_body)
            assert st_n == 200, s_n
            if stop_early:
                step2 = lambda m: (
                    m["type"] == "event" and m["event"]["event"] == "scenario_step" and m["event"]["index"] == 2
                )
                if not any(step2(m) for m in ws.received[before_len:]):
                    await ws.until(step2)
                await c.post("api/stop-session", {"run_id": s_n["run_id"], "instance": s_n["instance"], "force": False})
            if not any(is_ended(m) for m in ws.received[before_len:]):
                await ws.until(is_ended)
            neg_events = ws.received[before_len:]
            assert not any(m["type"] == "event" and m["event"]["event"] == "state"
                           and m["event"].get("handed_over") is True for m in neg_events)
            _, neg_sess = await c.get("api/session")
            assert neg_sess["session"]["scenario"]["status"] == expected_status
            assert neg_sess["session"]["scenario"]["handed_over"] is False
        await ws.close()
    run_stub_gui(talk, tmp_path / "ho", env=env)


def test_templates_subdir_is_excluded_and_multicase_returns_clean_error(tmp_path: Path) -> None:
    """Templates in scenarios/templates/ are excluded from listing/selection, and launcher check errors
    (such as a multi-case scenario selected without CLI --case or a direct template file) return clean errors."""
    root = tmp_path / "root"
    (root / "scenarios" / "templates").mkdir(parents=True)
    (root / "simulation.yaml").write_text("vehicle_sil_simulation: 3\n", encoding="utf-8")
    (root / "scenarios" / "templates" / "shared.yaml").write_text(
        "vehicle_sil_scenario_template: 2\nsteps:\n  - set: { Engine.engine.throttle: 10 }\n", encoding="utf-8")
    (root / "scenarios" / "direct_template.yaml").write_text(
        "vehicle_sil_scenario_template: 2\nsteps:\n  - set: { Engine.engine.throttle: 10 }\n", encoding="utf-8")
    (root / "scenarios" / "cases.yaml").write_text(
        "vehicle_sil_scenario: 2\ncases:\n  idle: {}\nsteps:\n  - set: { Engine.engine.throttle: 10 }\n",
        encoding="utf-8")

    # Custom fake launcher simulating real vehicle_sil_launch behavior on direct template and multi-case without --case
    from vehicle_sil_gui import __version__
    from vehicle_sil_gui.launcher import REQUIRED_FEATURES

    fake = tmp_path / "fake_launch.py"
    fake.write_text(
        "import json, sys\n"
        "from pathlib import Path\n"
        f"FEATURES = {list(REQUIRED_FEATURES)!r}\n"
        f"VERSION = {__version__!r}\n"
        "args = sys.argv[1:]\n"
        "if args[0] == 'version':\n"
        "    print(json.dumps({'vehicle_sil_launch': 1, 'vehicle_sil': VERSION,\n"
        "        'formats': {'check': 2, 'run': 3, 'events': 4, 'timeline': 2},\n"
        "        'features': FEATURES}))\n"
        "    raise SystemExit(0)\n"
        "if args[0] == 'check':\n"
        "    if '--request' in args:\n"
        "        req = json.loads(Path(args[args.index('--request') + 1]).read_text(encoding='utf-8'))\n"
        "        sc = req.get('scenario', '')\n"
        "    elif '--scenario' in args:\n"
        "        sc = args[args.index('--scenario') + 1]\n"
        "    else:\n"
        "        sc = ''\n"
        "    cfg_dir = Path(args[-1]).parent if '--' in args else Path('.')\n"
        "    text = (cfg_dir / sc).read_text(encoding='utf-8') if sc else ''\n"
        "    if 'vehicle_sil_scenario_template' in text:\n"
        "        print(json.dumps({'vehicle_sil_check': 2, 'file': 'simulation.yaml', 'result': 'failed',\n"
        "            'errors': 1, 'warnings': 0, 'notes': 0, 'participants': [], 'networks': [],\n"
        "            'findings': [{'severity': 'error', 'code': 'not-a-scenario', 'file': sc, 'line': 1,\n"
        "                'participant': None, 'network': None, 'message': 'not a runnable scenario'}],\n"
        "            'scenario': {'file': sc, 'name': None, 'steps': 0, 'inputs': None, 'lines': None}}))\n"
        "        raise SystemExit(1)\n"
        "    if 'cases:' in text:\n"
        "        print(json.dumps({'vehicle_sil_check': 2, 'file': 'simulation.yaml', 'result': 'usage',\n"
        "            'errors': 1, 'warnings': 0, 'notes': 0, 'participants': [], 'networks': [],\n"
        "            'findings': [{'severity': 'error', 'code': 'usage', 'file': None, 'line': None,\n"
        "                'participant': None, 'network': None,\n"
        "                'message': 'the scenario defines cases: give --case <name> with one of idle'}]}))\n"
        "        raise SystemExit(4)\n"
        "    print(json.dumps({'vehicle_sil_check': 2, 'file': 'simulation.yaml', 'result': 'passed',\n"
        "        'errors': 0, 'warnings': 0, 'notes': 0, 'participants': [], 'networks': [],\n"
        "        'findings': [], 'hot_eligibility': {'eligible': False, 'reason': None, 'message': None}}))\n"
        "    raise SystemExit(0)\n"
        "if args[0] == 'serve':\n"
        "    inst = '0123456789abcdef'\n"
        "    def mk_status(state, run=None, last=None, rev=0):\n"
        "        ok = {'ok': True, 'reason': None, 'message': None, 'caution': None}\n"
        "        return {'instance': inst, 'status_rev': rev, 'launcher_state': state,\n"
        "            'config': args[-1], 'eligibility': {'eligible': False, 'reason': None, 'message': None},\n"
        "            'launcher_allowed': {'prepare': ok, 'run': ok}, 'active_run_id': run,\n"
        "            'last_run_id': last, 'run_state': None}\n"
        "    print(json.dumps({'event': 'hello', 'seq': 0, 't_ms': 0, 'vehicle_sil_events': 4,\n"
        "        'vehicle_sil': VERSION, 'pid': 1, 'file': args[-1], 'arguments': args, 'launcher': inst}), flush=True)\n"
        "    print(json.dumps({'event': 'status', 'seq': 1, 't_ms': 0, 'id': None, **mk_status('unprepared')}), flush=True)\n"
        "    seq = 2\n"
        "    for raw in sys.stdin:\n"
        "        cmd = json.loads(raw)\n"
        "        if cmd.get('command') == 'run':\n"
        "            req = json.loads(Path(cmd['request']).read_text(encoding='utf-8'))\n"
        "            sc = req.get('scenario', '')\n"
        "            text = (Path(args[-1]).parent / sc).read_text(encoding='utf-8')\n"
        "            code = 'not-a-scenario' if 'vehicle_sil_scenario_template' in text else 'usage'\n"
        "            res_kind = 'check_failed' if code == 'not-a-scenario' else 'usage'\n"
        "            chk_res = 'failed' if code == 'not-a-scenario' else 'usage'\n"
        "            rid = f'{inst}-1'\n"
        "            print(json.dumps({'event': 'run_start', 'seq': seq, 't_ms': 1, 'run': rid, 'id': cmd.get('id')}), flush=True)\n"
        "            seq += 1\n"
        "            chk = {'vehicle_sil_check': 2, 'file': 'simulation.yaml', 'result': chk_res,\n"
        "                'errors': 1, 'warnings': 0, 'notes': 0, 'participants': [], 'networks': [],\n"
        "                'findings': [{'severity': 'error', 'code': code, 'message': code}]}\n"
        "            print(json.dumps({'event': 'check', 'seq': seq, 't_ms': 1, 'run': rid, 'check': chk}), flush=True)\n"
        "            seq += 1\n"
        "            print(json.dumps({'event': 'result', 'seq': seq, 't_ms': 1, 'run': rid,\n"
        "                'launcher_ends': True, 'status': mk_status('ending', None, rid, 2),\n"
        "                'result': {'vehicle_sil_run': 3, 'result': res_kind, 'ok': False,\n"
        "                    'message': 'refused', 'errors': 1, 'warnings': 0, 'notes': 0,\n"
        "                    'simulation': 'not_started', 'participants': [], 'check': chk,\n"
        "                    'findings': chk['findings']}}), flush=True)\n"
        "            raise SystemExit(1 if code == 'not-a-scenario' else 4)\n",
        encoding="utf-8",
    )
    fake.chmod(0o755)
    # Use sys.executable wrapper so shebang isn't needed
    launcher = tmp_path / "launch_wrap"
    launcher.write_text(f"#!{os.sys.executable}\nimport runpy\nrunpy.run_path({str(fake)!r}, run_name='__main__')\n",
                        encoding="utf-8")
    launcher.chmod(0o755)

    async def talk(c: Client) -> None:
        st, body = await c.get("api/scenarios?file=simulation.yaml")
        assert st == 200
        assert [f["path"] for f in body["scenarios"]] == ["scenarios/cases.yaml", "scenarios/direct_template.yaml"]

        # Template in scenarios/templates/ cannot be checked or run
        for ep in ("api/check", "api/run"):
            st, b = await c.post(ep, {"file": "simulation.yaml", "scenario": "scenarios/templates/shared.yaml"})
            assert (st, b["error"]["code"]) == (400, "scenario-not-listed"), (ep, b)

        # Multi-case without --case returns structured error cleanly
        st, chk_case = await c.post("api/check", {"file": "simulation.yaml", "scenario": "scenarios/cases.yaml"})
        assert st == 200 and chk_case["exit_code"] == 4 and chk_case["check"]["result"] == "usage"
        st, run_case = await c.post("api/run", {"file": "simulation.yaml", "scenario": "scenarios/cases.yaml"})
        assert (st, run_case["error"]["code"]) == (422, "check-failed"), run_case
        assert run_case["error"]["detail"]["result"] == "usage"

        # Direct template in scenarios/ returns not-a-scenario cleanly
        st, chk_tpl = await c.post("api/check", {"file": "simulation.yaml", "scenario": "scenarios/direct_template.yaml"})
        assert st == 200 and chk_tpl["exit_code"] == 1
        assert chk_tpl["check"]["findings"][0]["code"] == "not-a-scenario"
        st, run_tpl = await c.post("api/run", {"file": "simulation.yaml", "scenario": "scenarios/direct_template.yaml"})
        assert (st, run_tpl["error"]["code"]) == (422, "check-failed"), run_tpl
        assert run_tpl["error"]["detail"]["findings"][0]["code"] == "not-a-scenario"

        # Server remains healthy
        st, sess = await c.get("api/session")
        assert st == 200 and sess["session"] is None
    run_stub_gui(talk, tmp_path, root=root, launcher=launcher)


def test_stub_launcher_stringifies_param_values_for_check_contract(tmp_path: Path) -> None:
    import json
    import subprocess
    import sys

    from vehicle_sil_gui.contracts import CheckObject

    root = tmp_path / "root"
    (root / "scenarios").mkdir(parents=True)
    shutil.copy(REPOSITORY / "gui/server/tests/configs/simulation.yaml", root / "simulation.yaml")
    (root / "scenarios" / "typed_values.yaml").write_text(
        "vehicle_sil_scenario: 2\n"
        "name: typed values\n"
        "parameters:\n"
        "  step_val:\n"
        "    type: integer\n"
        "    values: [0, 10, 20]\n"
        "    default: 10\n"
        "  gain:\n"
        "    type: number\n"
        "    values: [0.0, 1.0, 2.5]\n"
        "    default: 1.0\n"
        "  enabled:\n"
        "    type: boolean\n"
        "    values: [true, false]\n"
        "    default: true\n"
        "cases:\n"
        "  c1:\n"
        "    params:\n"
        "      step_val: 10\n"
        "steps:\n"
        "  - at_ms: 0\n"
        "    set: { Engine.engine.demand: 50 }\n",
        encoding="utf-8",
    )
    stub = REPOSITORY / "gui/server/tests/stub_launcher.py"
    proc = subprocess.run(
        [
            sys.executable,
            str(stub),
            "check",
            "--json",
            "--scenario",
            "scenarios/typed_values.yaml",
            "--case",
            "c1",
            str(root / "simulation.yaml"),
        ],
        capture_output=True,
        text=True,
        check=True,
    )
    data = json.loads(proc.stdout)
    validated = CheckObject.model_validate(data)
    assert validated.scenario is not None
    by_name = {m.name: m.values for m in (validated.scenario.param_meta or [])}
    assert by_name["step_val"] == ["0", "10", "20"]
    assert by_name["gain"] == ["0.0", "1.0", "2.5"]
    assert by_name["enabled"] == ["true", "false"]


def test_save_scenario_confinement_overwrite_and_no_save(tmp_path: Path) -> None:
    import hashlib
    from fake_runtime import in_process_gui
    from vehicle_sil_gui.launcher import Launcher, scenario_only_check_command

    symlinks = os.name != "nt"

    root = tmp_path / "workspace"
    root.mkdir()
    (root / "simulation.yaml").write_text(
        "vehicle_sil_simulation: 3\nparticipants:\n  - name: Engine\n    command: [echo, ok]\n",
        encoding="utf-8",
    )

    valid_yaml = (
        "vehicle_sil_scenario: 2\n"
        "name: saved throttle test\n"
        "params:\n"
        "  target: 40.0\n"
        "steps:\n"
        "  - at_ms: 0\n"
        "    set:\n"
        '      Engine.throttle: "${target}"\n'
        "  - after_ms: 20\n"
        "    expect:\n"
        "      Engine.rpm: { ge: 1000 }\n"
    )

    # 1. --no-save -> 403 save-disabled without touching disk
    async def check_no_save(c: Client) -> None:
        st, err = await c.post("api/scenario", {"file": "scenarios/new.yaml", "text": valid_yaml})
        assert st == 403 and err["error"]["code"] == "save-disabled", (st, err)
        assert not (root / "scenarios").exists()

    run_stub_gui(check_no_save, tmp_path, root=root, save=False)

    # 2. Strict path confinement, overwrite protection, symlink escapes, and YAML validation
    async def run_in_process() -> None:
        async with in_process_gui(root) as env:
            for bad_path, expected_codes in (
                ("simulation.yaml", {"outside-root", "invalid-path"}),
                ("other/test.yaml", {"outside-root", "invalid-path"}),
                ("scenarios", {"outside-root", "invalid-path"}),
                ("scenarios/", {"outside-root", "invalid-path"}),
                ("scenarios/readme.txt", {"invalid-path"}),
                ("scenarios/.hidden.yaml", {"invalid-path"}),
                ("scenarios/.sub/test.yaml", {"invalid-path"}),
                ("../scenarios/escape.yaml", {"outside-root", "invalid-path"}),
                ("scenarios/../../escape.yaml", {"outside-root", "invalid-path"}),
                ("/tmp/scenarios/abs.yaml", {"outside-root", "invalid-path"}),
            ):
                st, err = await env.client.post("api/scenario", {"file": bad_path, "text": valid_yaml})
                assert st == 400 and err["error"]["code"] in expected_codes, (bad_path, st, err)

            # Invalid YAML / non-scenario -> 422 invalid-scenario, zero partial files or directories created!
            for bad_text in (
                "not: [valid: yaml\n",
                "vehicle_sil_simulation: 3\nparticipants: []\n",
                "vehicle_sil_scenario: 1\nsteps: []\n",
                "vehicle_sil_scenario: 2\nsteps: not-a-list\n",
                "vehicle_sil_scenario: 2\nunknown_top_key: 1\nsteps: []\n",
            ):
                st, err = await env.client.post(
                    "api/scenario",
                    {"file": "scenarios/never_created/bad.yaml", "text": bad_text},
                )
                assert st == 422 and err["error"]["code"] == "invalid-scenario", (bad_text, st, err)
                assert not (root / "scenarios" / "never_created").exists()

            # Valid save creates parent directory and returns exact SHA-256 stamp.
            st_ok, saved = await env.client.post(
                "api/scenario",
                {"file": "scenarios/sub/new_test.yaml", "text": valid_yaml},
            )
            assert st_ok == 200, saved
            expected_stamp = hashlib.sha256(valid_yaml.encode("utf-8")).hexdigest()
            assert saved == {"file": "scenarios/sub/new_test.yaml", "stamp": expected_stamp}
            assert (root / "scenarios" / "sub" / "new_test.yaml").read_text(encoding="utf-8") == valid_yaml

            # Duplicate save without overwrite -> 409 already-exists, file untouched.
            updated_yaml = valid_yaml.replace("40.0", "65.0")
            for payload in (
                {"file": "scenarios/sub/new_test.yaml", "text": updated_yaml},
                {"file": "scenarios/sub/new_test.yaml", "text": updated_yaml, "overwrite": False},
            ):
                st_dup, err_dup = await env.client.post("api/scenario", payload)
                assert st_dup == 409 and err_dup["error"]["code"] == "already-exists", (st_dup, err_dup)
                assert (root / "scenarios" / "sub" / "new_test.yaml").read_text(encoding="utf-8") == valid_yaml

            # Overwrite=True atomically replaces content and returns updated stamp.
            st_ow, saved_ow = await env.client.post(
                "api/scenario",
                {"file": "scenarios/sub/new_test.yaml", "text": updated_yaml, "overwrite": True},
            )
            assert st_ow == 200, saved_ow
            assert saved_ow["stamp"] == hashlib.sha256(updated_yaml.encode("utf-8")).hexdigest()
            assert (root / "scenarios" / "sub" / "new_test.yaml").read_text(encoding="utf-8") == updated_yaml

            if symlinks:
                outside = tmp_path / "outside_victim.yaml"
                outside.write_text("DO_NOT_OVERWRITE\n", encoding="utf-8")
                (root / "scenarios" / "link_leaf.yaml").symlink_to(outside)
                st_sym, err_sym = await env.client.post(
                    "api/scenario",
                    {"file": "scenarios/link_leaf.yaml", "text": valid_yaml, "overwrite": True},
                )
                assert st_sym == 400 and err_sym["error"]["code"] == "outside-root", (st_sym, err_sym)
                assert outside.read_text(encoding="utf-8") == "DO_NOT_OVERWRITE\n"

                outside_dir = tmp_path / "outside_dir"
                outside_dir.mkdir()
                (root / "scenarios" / "linked_dir").symlink_to(outside_dir, target_is_directory=True)
                st_sdir, err_sdir = await env.client.post(
                    "api/scenario",
                    {"file": "scenarios/linked_dir/escape.yaml", "text": valid_yaml},
                )
                assert st_sdir == 400 and err_sdir["error"]["code"] == "outside-root", (st_sdir, err_sdir)
                assert not (outside_dir / "escape.yaml").exists()

    # Pure unit check: scenario_only_check_command builds the exact expected CLI invocation.

    fake_l = Launcher(Path("/opt/vehicle_sil_launch"))
    assert scenario_only_check_command(fake_l, "scenarios/a.yaml") == [
        "/opt/vehicle_sil_launch", "check", "--scenario-only", "--json", "--", "scenarios/a.yaml",
    ]
    assert scenario_only_check_command(fake_l, "scenarios/a.yaml", text_from_stdin=True) == [
        "/opt/vehicle_sil_launch", "check", "--scenario-only", "--text-from-stdin", "--json", "--", "scenarios/a.yaml",
    ]

    asyncio.run(run_in_process())
