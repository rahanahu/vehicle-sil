# SPDX-License-Identifier: MIT
"""Schema and launcher contract tests for run requests (schema/run-request.schema.json)."""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import json
import os
import re
import tempfile
import threading
import unittest
from pathlib import Path
import sys

_SCHEMA_TESTS_DIR = str(Path(__file__).resolve().parent)
if _SCHEMA_TESTS_DIR not in sys.path:
    sys.path.insert(0, _SCHEMA_TESTS_DIR)

from _schema_support import (
    EXAMPLE_DIR,
    LAUNCH,
    ROOT,
    RUN_REQUEST,
    SCHEMA_DIR,
    check,
    documents,
    listed,
    needs_launcher,
    pages,
    problems,
)


R = '"vehicle_sil_run_request": 1'
REQUEST_SAMPLES = [
    ("the least", "{" + R + "}", "valid"),
    ("every key", "{" + R + ', "$schema": "../schema/run-request.schema.json", "variant": "left_hand", '
     '"params": {"target_speed": "80", "gear": 3, "lamp": true}, "scenario": "scenarios/brake.yaml", '
     '"case": "nominal", "disable": ["B"], '
     '"enable": ["C"], "manual": ["A"], "connect": {"ETH_EXT": "enp3s0", "CAN1": "physical:1", "LIN1": "none"}, '
     '"time_policy": "free", "speed": 2.5, "start_paused": false, "strict": true}', "valid"),
    ("a paused start (not with a scenario: that is a rule of the request, not of the file)",
     "{" + R + ', "start_paused": true}', "valid"),
    ("speed max", "{" + R + ', "speed": "max"}', "valid"),
    ("params without a scenario (they wait for a run with one)", "{" + R + ', "params": {"rpm": 650}}', "valid"),
    ("variant null", "{" + R + ', "variant": null}', "invalid"),
    ("scenario null", "{" + R + ', "scenario": null}', "invalid"),
    ("params null", "{" + R + ', "params": null}', "invalid"),
    ("disable null", "{" + R + ', "disable": null}', "invalid"),
    ("connect null", "{" + R + ', "connect": null}', "invalid"),
    ("time_policy null", "{" + R + ', "time_policy": null}', "invalid"),
    ("strict null", "{" + R + ', "strict": null}', "invalid"),
    ("empty lists and mappings", "{" + R + ', "params": {}, "disable": [], "enable": [], "manual": [], "connect": {}}', "valid"),
    ("no version", '{"strict": true}', "invalid"),
    ("another version", '{"vehicle_sil_run_request": 2}', "invalid"),
    ("the version as a text", '{"vehicle_sil_run_request": "1"}', "invalid"),
    ("an unknown key", "{" + R + ', "conect": {}}', "invalid"),
    ("what the caller decides: the configuration file", "{" + R + ', "file": "simulation.yaml"}', "invalid"),
    ("what the caller decides: the timeline", "{" + R + ', "timeline": "t.json"}', "invalid"),
    ("variant as a number", "{" + R + ', "variant": 5}', "invalid"),
    ("an empty variant", "{" + R + ', "variant": ""}', "invalid"),
    ("scenario as a list", "{" + R + ', "scenario": ["a.yaml"]}', "invalid"),
    ("an empty scenario", "{" + R + ', "scenario": ""}', "invalid"),
    ("params as a list", "{" + R + ', "params": [1]}', "invalid"),
    ("a parameter with a list", "{" + R + ', "params": {"x": [1]}}', "invalid"),
    ("a parameter's name with a dash", "{" + R + ', "params": {"idle-rpm": 1}}', "invalid"),
    ("a parameter that uses another", "{" + R + ', "params": {"x": "${y}"}}', "invalid"),
    ("disable as a text", "{" + R + ', "disable": "B"}', "invalid"),
    ("enable with a number", "{" + R + ', "enable": [1]}', "invalid"),
    ("manual with an empty name", "{" + R + ', "manual": [""]}', "invalid"),
    ("connect as a list", "{" + R + ', "connect": ["CAN1=physical:1"]}', "invalid"),
    ("a target as a number", "{" + R + ', "connect": {"CAN1": 1}}', "invalid"),
    ("a target that is null", "{" + R + ', "connect": {"CAN1": null}}', "invalid"),
    ("a network without a name", "{" + R + ', "connect": {"": "eth0"}}', "invalid"),
    ("another time policy", "{" + R + ', "time_policy": "warn"}', "invalid"),
    ("a speed as a text", "{" + R + ', "speed": "2"}', "invalid"),
    ("speed 0", "{" + R + ', "speed": 0}', "invalid"),
    ("a speed above the range", "{" + R + ', "speed": 2000000}', "invalid"),
    ("speed null", "{" + R + ', "speed": null}', "invalid"),
    ("start_paused as a text", "{" + R + ', "start_paused": "true"}', "invalid"),
    ("strict as a number", "{" + R + ', "strict": 1}', "invalid"),
    ("after_scenario stop", "{" + R + ', "after_scenario": "stop"}', "valid"),
    ("after_scenario pause", "{" + R + ', "scenario": "scenarios/brake.yaml", "after_scenario": "pause"}', "valid"),
    ("after_scenario invalid", "{" + R + ', "after_scenario": "continue"}', "invalid"),
    ("after_scenario null", "{" + R + ', "after_scenario": null}', "invalid"),
    ("case valid", "{" + R + ', "scenario": "scenarios/brake.yaml", "case": "-10C"}', "valid"),
    ("case empty", "{" + R + ', "case": ""}', "invalid"),
    ("case null", "{" + R + ', "case": null}', "invalid"),
    ("case number", "{" + R + ', "case": 1}', "invalid"),
    ("cli_params is serve intent only", "{" + R + ', "cli_params": {"x": "1"}}', "invalid"),
    ("record valid", "{" + R + ', "record": ["Engine.engine.speed", "Dashboard.ecu.connected"]}', "valid"),
    ("record empty", "{" + R + ', "record": []}', "valid"),
    ("record string", "{" + R + ', "record": "Engine.engine.speed"}', "invalid"),
    ("record empty item", "{" + R + ', "record": [""]}', "invalid"),
    ("record non-string item", "{" + R + ', "record": [1]}', "invalid"),
    ("record null", "{" + R + ', "record": null}', "invalid"),
    ("record_after_fail_ms valid", "{" + R + ', "scenario": "scenarios/brake.yaml", "record_after_fail_ms": 300}', "valid"),
    ("record_after_fail_ms min", "{" + R + ', "scenario": "scenarios/brake.yaml", "record_after_fail_ms": 1}', "valid"),
    ("record_after_fail_ms max", "{" + R + ', "scenario": "scenarios/brake.yaml", "record_after_fail_ms": 600000}', "valid"),
    ("record_after_fail_ms zero", "{" + R + ', "scenario": "scenarios/brake.yaml", "record_after_fail_ms": 0}', "invalid"),
    ("record_after_fail_ms negative", "{" + R + ', "scenario": "scenarios/brake.yaml", "record_after_fail_ms": -5}', "invalid"),
    ("record_after_fail_ms above max", "{" + R + ', "scenario": "scenarios/brake.yaml", "record_after_fail_ms": 600001}', "invalid"),
    ("record_after_fail_ms float", "{" + R + ', "scenario": "scenarios/brake.yaml", "record_after_fail_ms": 1.5}', "invalid"),
    ("record_after_fail_ms string", "{" + R + ', "scenario": "scenarios/brake.yaml", "record_after_fail_ms": "300"}', "invalid"),
    ("record_after_fail_ms null", "{" + R + ', "scenario": "scenarios/brake.yaml", "record_after_fail_ms": null}', "invalid"),
    ("record_events true", "{" + R + ', "record_events": true}', "valid"),
    ("record_events false", "{" + R + ', "record_events": false}', "valid"),
    ("record_events int", "{" + R + ', "record_events": 1}', "invalid"),
    ("record_events string", "{" + R + ', "record_events": "true"}', "invalid"),
    ("record_events null", "{" + R + ', "record_events": null}', "invalid"),
    ("record_can true", "{" + R + ', "record_can": true}', "valid"),
    ("record_can false", "{" + R + ', "record_can": false}', "valid"),
    ("record_can int", "{" + R + ', "record_can": 1}', "invalid"),
    ("record_can string", "{" + R + ', "record_can": "true"}', "invalid"),
    ("record_can null", "{" + R + ', "record_can": null}', "invalid"),
    ("allow_scenarios true", "{" + R + ', "allow_scenarios": true}', "valid"),
    ("allow_scenarios false", "{" + R + ', "allow_scenarios": false}', "valid"),
    ("allow_scenarios int", "{" + R + ', "allow_scenarios": 1}', "invalid"),
    ("allow_scenarios string", "{" + R + ', "allow_scenarios": "true"}', "invalid"),
    ("allow_scenarios null", "{" + R + ', "allow_scenarios": null}', "invalid"),
    ("samples every_step", "{" + R + ', "samples": "every_step"}', "valid"),
    ("samples single participant", "{" + R + ', "samples": ["Engine"]}', "valid"),
    ("samples multiple participants", "{" + R + ', "samples": ["Engine", "Dashboard"]}', "valid"),
    ("samples empty array", "{" + R + ', "samples": []}', "invalid"),
    ("samples empty string", "{" + R + ', "samples": ""}', "invalid"),
    ("samples invalid string", "{" + R + ', "samples": "as_sent"}', "invalid"),
    ("samples other string", "{" + R + ', "samples": "all"}', "invalid"),
    ("samples empty item", "{" + R + ', "samples": [""]}', "invalid"),
    ("samples non-string item", "{" + R + ', "samples": [1]}', "invalid"),
    ("samples null", "{" + R + ', "samples": null}', "invalid"),
    ("samples bool", "{" + R + ', "samples": true}', "invalid"),
    ("samples object", "{" + R + ', "samples": {}}', "invalid"),
    ("faults valid", "{" + R + ', "faults": [{"network": "J1939_CAN", "participant": "Engine", "direction": "both", "from_ms": 0, "until_ms": 100}, {"network": "J1939_CAN", "participant": "Dashboard", "controller": "CAN1", "direction": "rx", "from_ms": 10, "until_ms": 50}]}', "valid"),
    ("faults empty", "{" + R + ', "faults": []}', "valid"),
    ("faults not array", "{" + R + ', "faults": {}}', "invalid"),
    ("faults null", "{" + R + ', "faults": null}', "invalid"),
    ("faults bad direction", "{" + R + ', "faults": [{"network": "J1939_CAN", "participant": "Engine", "direction": "in", "from_ms": 0, "until_ms": 100}]}', "invalid"),
    ("faults negative from_ms", "{" + R + ', "faults": [{"network": "J1939_CAN", "participant": "Engine", "direction": "tx", "from_ms": -5, "until_ms": 100}]}', "invalid"),
    ("faults missing until_ms", "{" + R + ', "faults": [{"network": "J1939_CAN", "participant": "Engine", "direction": "tx", "from_ms": 0}]}', "invalid"),
    ("faults unknown key", "{" + R + ', "faults": [{"network": "J1939_CAN", "participant": "Engine", "direction": "tx", "from_ms": 0, "until_ms": 100, "extra": 1}]}', "invalid"),
]


def request_files() -> list[Path]:
    """The request files that people read as examples: the JSON files of examples/ and template/ with the key."""
    out = []
    for top in ("examples", "template"):
        for path in sorted((ROOT / top).rglob("*.json")):
            if {"build", "tools", "node_modules"} & set(path.relative_to(ROOT).parts):
                continue
            try:
                data = json.loads(path.read_text(encoding="utf-8"))
            except (json.JSONDecodeError, UnicodeDecodeError):
                continue
            if isinstance(data, dict) and "vehicle_sil_run_request" in data:
                out.append(path)
    return out


def json_blocks(path: Path) -> list[tuple[int, str]]:
    """The ```json blocks of a document: (line of the fence, the text)."""
    lines = path.read_text(encoding="utf-8").split("\n")
    out = []
    i = 0
    while i < len(lines):
        if lines[i].strip() == "```json":
            end = next(j for j in range(i + 1, len(lines)) if lines[j].strip() == "```")
            out.append((i + 1, "\n".join(lines[i + 1:end])))
            i = end
        i += 1
    return out


class RunRequestSchema(unittest.TestCase):
    maxDiff = None

    def test_it_refuses_unknown_keys_and_describes_its_keys(self):
        self.assertIs(RUN_REQUEST.get("additionalProperties"), False)
        self.assertEqual(RUN_REQUEST["required"], ["vehicle_sil_run_request"])
        for key, value in RUN_REQUEST["properties"].items():
            self.assertTrue(value.get("description"), f"run-request.schema.json: {key} has no description (the text an "
                                                      "editor shows for the key)")

    def test_the_samples_are_valid_or_not_as_they_say(self):
        for what, text, verdict in REQUEST_SAMPLES:
            said = problems(RUN_REQUEST, json.loads(text))
            if verdict == "invalid":
                self.assertNotEqual(said, [], f"{what}: the schema should refuse\n{text}")
            else:
                self.assertEqual(said, [], f"{what}: the schema should accept\n{text}")

    def test_the_examples_are_valid_and_name_the_schema(self):
        files = request_files()
        self.assertGreater(len(files), 0, "examples/ has no request file any more (a JSON file with "
                                          "vehicle_sil_run_request)")
        for path in files:
            data = json.loads(path.read_text(encoding="utf-8"))
            where = path.relative_to(ROOT).as_posix()
            self.assertEqual(problems(RUN_REQUEST, data), [],
                             f"{where} is not valid for schema/run-request.schema.json: if the launcher reads the "
                             "file, the schema is too strict; correct the schema")
            self.assertIn("$schema", data, f"{where}: name the schema in \"$schema\", so that an editor checks the file")
            target = (path.parent / data["$schema"]).resolve()
            in_template = where.startswith("template/")
            expected = (ROOT / "template" / "schema" if in_template else SCHEMA_DIR) / "run-request.schema.json"
            self.assertEqual(target, expected.resolve(), f"{where}: \"$schema\" must lead to {expected.relative_to(ROOT)}")

    def test_the_json_of_the_documents_is_valid(self):
        seen = 0
        for path in documents():
            for line, text in json_blocks(path):
                try:
                    data = json.loads(text)
                except json.JSONDecodeError:
                    continue  # a sketch, or the output of a command
                if not isinstance(data, dict) or "vehicle_sil_run_request" not in data:
                    continue
                seen += 1
                self.assertEqual(problems(RUN_REQUEST, data), [],
                                 f"{path.relative_to(ROOT).as_posix()}:{line}: the JSON block is not valid for "
                                 "schema/run-request.schema.json: correct the block, or the schema if the launcher "
                                 "reads it")
        self.assertGreater(seen, 1, "the documents show no request file any more (docs/simulation-run.md and its "
                                    "Japanese page)")

    def test_every_key_is_in_its_document(self):
        run_pages = pages("simulation-run.md")
        self.assertEqual(len(run_pages), 2, "docs/simulation-run.md or its Japanese page is missing")
        for path in run_pages:
            spans = set(re.findall(r"`([^`\n]+)`", path.read_text(encoding="utf-8")))
            for key in RUN_REQUEST["properties"]:
                self.assertIn(key, spans, f"{path.relative_to(ROOT).as_posix()} has no `{key}` (the table of the keys of "
                                          "the request file)")


@needs_launcher
class RunRequestSchemaAndLauncher(unittest.TestCase):
    maxDiff = None

    @classmethod
    def setUpClass(cls):
        if not Path(LAUNCH).is_file():
            raise AssertionError(f"VEHICLE_SIL_LAUNCH_EXE is {LAUNCH!r}, which is not a file: build vehicle_sil_launch")
        cls.temporary = tempfile.TemporaryDirectory(prefix="vehicle-sil-request-")
        cls.directory = Path(cls.temporary.name)
        cls.count = 0
        cls._lock = threading.Lock()

    @classmethod
    def tearDownClass(cls):
        cls.temporary.cleanup()

    def refusal(self, text: str) -> list[str]:
        """What `check --request` says is wrong with the request file of `text` (the configuration is not reached)."""
        with type(self)._lock:
            type(self).count += 1
            count = self.count
        path = self.directory / f"request{count}.json"
        path.write_text(text, encoding="utf-8", newline="\n")
        report = check("--request", str(path), str(self.directory / "no-configuration.yaml"))
        said = [f["message"] for f in report["findings"] if f["message"].startswith(str(path))]
        self.assertEqual(bool(said), report["result"] == "usage",
                         f"a request file with a mistake is a usage error that names the file, and nothing else is: {report}")
        return said

    def test_the_keys_are_the_launchers(self):
        said = self.refusal("{" + R + ', "zz_probe": 1}')
        match = re.search(r"the keys here \((.*)\)$|\(the keys here: (.*)\)$", said[0]) if len(said) == 1 else None
        self.assertTrue(match, f"expected one error about zz_probe that lists the keys, got {said}")
        launcher_keys = listed(match.group(1) or match.group(2)) | {"$schema"}  # an editor's key, which the launcher skips
        schema_keys = set(RUN_REQUEST["properties"])
        self.assertEqual(schema_keys, launcher_keys,
                         "schema/run-request.schema.json and the launcher know different keys (only in the schema: "
                         f"{sorted(schema_keys - launcher_keys)}; only in the launcher: "
                         f"{sorted(launcher_keys - schema_keys)}): add or remove them in the schema, with a description")

    def test_the_launcher_reads_what_the_schema_accepts_and_refuses_what_it_refuses(self):
        workers = min(os.cpu_count() or 4, 4)
        with ThreadPoolExecutor(max_workers=workers) as pool:
            results = list(pool.map(lambda sample: (sample, self.refusal(sample[1])), REQUEST_SAMPLES))
        for (what, text, verdict), said in results:
            if verdict == "valid":
                self.assertEqual(said, [], f"request sample '{what}': the schema accepts it, the launcher does not; "
                                           f"correct the sample or the schema\n{text}")
            else:
                self.assertNotEqual(said, [], f"request sample '{what}': the launcher reads it without an error; the "
                                              f"schema refuses a file that is right: loosen the schema\n{text}")

    @unittest.skipUnless(EXAMPLE_DIR, "VEHICLE_SIL_EXAMPLE_DIR is not set")
    def test_the_request_files_of_the_example_pass_the_check(self):
        example = ROOT / "examples" / "ecu_main"
        files = [p for p in request_files() if example in p.parents]
        self.assertGreater(len(files), 0, "examples/ecu_main has no request file any more")
        for path in files:
            report = check("--request", str(path), str(Path(EXAMPLE_DIR) / "simulation.yaml"))
            self.assertEqual(report["result"], "passed",
                             f"vehicle_sil_launch check --request {path.relative_to(ROOT).as_posix()} with the built "
                             f"example: {report['findings']}")


if __name__ == "__main__":
    unittest.main(verbosity=2)
