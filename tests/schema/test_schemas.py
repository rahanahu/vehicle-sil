# SPDX-License-Identifier: MIT
"""Tests of the JSON Schemas of the simulation configuration and of a scenario (schema/): that they say what the
launcher's readers say (libs/config/src/config.cpp, libs/scenario/src/scenario.cpp), no more.

    python tests/schema/test_schemas.py          (exit code 0 when every test passes)
    python tests/schema/test_schemas.py --sync   (sync shared scenario definitions in schema/scenario-template.schema.json)

Without the launcher (the files only):
  - the schemas are JSON Schemas, and every $ref in them leads somewhere;
  - every configuration and scenario of examples/, template/ and the GUI server's tests, and every one a document
    shows (docs/, the READMEs; the English and the Japanese pages), is valid; the samples below are valid or not as
    they say;
  - every key of the schemas is in the document of its file (docs/simulation-config.md, docs/scenario.md, and their
    Japanese pages in docs/ja/);
  - template/schema/ holds no tracked duplicate copies, scripts/package.py stages every template schema from its
    canonical source, and the first line of each YAML file of examples/
    and template/ names the schema of its kind (# yaml-language-server: $schema=<relative path>);
  - the timeline files of tests/launch/timeline/ (what the scenario's engine writes for `run --timeline`) are valid
    for schema/timeline.schema.json, every key of that schema is described, and files with a mistake are not valid;
  - the timeline files that the tests of the timeline page use (gui/timeline/tests/fixtures/) are valid too, so that
    the page is not tested on a shape the launcher cannot write.

With the built examples (VEHICLE_SIL_EXAMPLE_DIR):
  - the first line of each copy of an example's YAML file in the build directory leads to a copy of its schema.

With the launcher (VEHICLE_SIL_LAUNCH_EXE, and VEHICLE_SIL_EXAMPLE_DIR with the built examples/ecu_main; CTest sets
both, as schema.files_and_launcher):
  - the keys of every mapping are the ones the launcher knows: an unknown key is given to `check` at each place, and
    its message lists the keys there;
  - the kinds of network and the kinds of step are the launcher's;
  - `check` passes every sample the schema passes (unless the sample says the schema cannot tell), and fails every
    sample the schema fails: the schema never refuses a file that the launcher reads;
  - the timeline file of a run of the example (`run --scenario --timeline`) is valid for schema/timeline.schema.json.

The request file (schema/run-request.schema.json; run --request, check --request) the same way: the schema's keys
are described, in docs/simulation-run.md and the ones the launcher knows; the request files of examples/ and the
JSON blocks of the documents are valid; the launcher reads the samples the schema accepts and refuses the others.

Needs PyYAML and jsonschema (the `schema` dependency group of pyproject.toml).
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import copy
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

import jsonschema

_SCHEMA_TESTS_DIR = str(Path(__file__).resolve().parent)
if _SCHEMA_TESTS_DIR not in sys.path:
    sys.path.insert(0, _SCHEMA_TESTS_DIR)

from _schema_support import (
    BENCHMARK_REPORT,
    CODEC,
    CONTROL_METRICS,
    DASHBOARD,
    EXAMPLE_DIR,
    KINDS,
    LAUNCH,
    Launcher,
    MODELINE,
    PEER,
    PROJECT,
    ROOT,
    RUN_REQUEST,
    SCENARIO,
    SCENARIO_TEMPLATE,
    SCHEMA_DIR,
    SIMULATION,
    TIMELINE,
    documents,
    keys_of,
    listed,
    load,
    needs_launcher,
    pages,
    problems,
    resolve,
    without_required,
)
from test_schema_metrics_benchmark import (
    BenchmarkReportSchema,
    ControlMetricsOfARun,
    ControlMetricsSchema,
)
from test_schema_project_gui_codec import (
    CodecSchema,
    DashboardSchema,
    ProjectSchema,
)
from test_schema_request import (
    RunRequestSchema,
    RunRequestSchemaAndLauncher,
)
from test_schema_timeline import (
    TimelineOfARun,
    TimelineSchema,
)
from vehicle_sil_control.yaml_contract import YamlContractError

# Canonical schema sources staged into schema/ of a project archive by scripts/package.py.
TEMPLATE_SCHEMA_SOURCES = {
    "simulation.schema.json": "schema/simulation.schema.json",
    "peer.schema.json": "schema/peer.schema.json",
    "scenario.schema.json": "schema/scenario.schema.json",
    "scenario-template.schema.json": "schema/scenario-template.schema.json",
    "run-request.schema.json": "schema/run-request.schema.json",
    "dashboard.schema.json": "gui/protocol/dashboard.schema.json",
    "project.schema.json": "schema/project.schema.json",
    "codec.schema.json": "schema/codec.schema.json",
    "timeline.schema.json": "schema/timeline.schema.json",
    "control-metrics.schema.json": "schema/control-metrics.schema.json",
    "derived.schema.json": "schema/derived.schema.json",
}
# Definitions in scenario-template.schema.json that intentionally keep template-specific wording/patterns
# (templates allow relative '..' segments that do not escape the root scenario directory).
TEMPLATE_SPECIFIC_OVERRIDES = (
    ("template_path", "pattern"),
    ("template_path", "description"),
    ("step_template", "properties", "template", "description"),
    ("points_file", "properties", "file", "pattern"),
    ("points_file", "properties", "file", "description"),
)


def _get_nested(mapping: dict, path: tuple[str, ...]):
    cur = mapping
    for part in path:
        cur = cur[part]
    return cur


def _set_nested(mapping: dict, path: tuple[str, ...], value) -> None:
    cur = mapping
    for part in path[:-1]:
        cur = cur[part]
    cur[path[-1]] = value


def sync_scenario_template_schema(scenario_schema: dict, template_schema: dict) -> dict:
    """Return a copy of `template_schema` with every shared definition synchronized from `scenario_schema`,
    preserving only `parameter_def` and the intentional template-specific path overrides."""
    out = copy.deepcopy(template_schema)
    old_defs = template_schema["definitions"]
    new_defs: dict = {}
    for key, value in scenario_schema["definitions"].items():
        new_defs[key] = copy.deepcopy(value)
    for path in TEMPLATE_SPECIFIC_OVERRIDES:
        _set_nested(new_defs, path, copy.deepcopy(_get_nested(old_defs, path)))
    if "parameter_def" in old_defs:
        new_defs["parameter_def"] = copy.deepcopy(old_defs["parameter_def"])
    out["definitions"] = new_defs
    return out


def sync_schemas(root: Path = ROOT) -> list[str]:
    """Synchronize `schema/scenario-template.schema.json` from `schema/scenario.schema.json`.
    Returns the relative POSIX paths of modified files."""
    updated: list[str] = []
    scenario_path = root / "schema" / "scenario.schema.json"
    template_path = root / "schema" / "scenario-template.schema.json"
    scenario_data = json.loads(scenario_path.read_text(encoding="utf-8"))
    template_data = json.loads(template_path.read_text(encoding="utf-8"))
    synced_template = sync_scenario_template_schema(scenario_data, template_data)
    rendered = json.dumps(synced_template, indent=2, ensure_ascii=False) + "\n"
    if template_path.read_text(encoding="utf-8") != rendered:
        template_path.write_text(rendered, encoding="utf-8", newline="\n")
        updated.append("schema/scenario-template.schema.json")
    return updated
# The schema of each kind of file, by the key that says the format version.


# --- reading YAML with the shared vehicle-sil YAML 1.2 Core contract ------------------------------------------




def simulation_mappings() -> dict[str, dict]:
    """Each mapping of the configuration whose keys are fixed: its name here, and its schema."""
    definitions = SIMULATION["definitions"]
    variable = next(o for o in definitions["variable"]["oneOf"] if o.get("type") == "object")
    variant = definitions["variant"]
    return {
        "top": SIMULATION,
        "network": SIMULATION["properties"]["networks"]["items"],
        "participant": SIMULATION["properties"]["participants"]["items"],
        "variable": variable,
        "variant": variant,
        "variant participant": variant["properties"]["participants"]["additionalProperties"],
        "j1939 node": definitions["j1939_nodes"]["items"],
        "can external": definitions["external_can"],
        "ethernet external": definitions["external_ethernet"],
        "network codec": definitions["network_codec"],
        "fault": definitions["can_fault"],
    }


def step_kinds() -> dict[str, dict]:
    """Each kind of step (the key that makes it one) with its schema."""
    kinds = {}
    for entry in SCENARIO["definitions"]["step"]["oneOf"]:
        name = entry["$ref"].rsplit("/", 1)[1]
        kinds[name.removeprefix("step_")] = resolve(SCENARIO, entry)
    return kinds


# The shapes of a wave that are mappings (points is a list), each with what the launcher needs to read its keys.
WAVE_SHAPES_WITH_KEYS = {
    "sine": "amplitude: 1, period_ms: 100",
    "triangle": "amplitude: 1, period_ms: 100",
    "sawtooth": "amplitude: 1, period_ms: 100",
    "square": "low: 0, high: 1, period_ms: 100",
    "pulse": "value: 1, width_ms: 50",
    "noise": "amplitude: 1, hold_ms: 10, seed: 1",
    "chirp": "amplitude: 1, from_hz: 1, to_hz: 2",
    "lag": "to: 1, tau_ms: 100",
    "chatter": "to: 1, interval_ms: 10",
}


def scenario_mappings() -> dict[str, dict]:
    definitions = SCENARIO["definitions"]
    comparison = next(o for o in definitions["condition"]["anyOf"] if o.get("type") == "object")
    expect_can_signal = next(o for o in definitions["expect_can_signal_condition"]["anyOf"] if o.get("type") == "object")
    step = {"properties": {}}
    for kind in step_kinds().values():
        step["properties"].update(kind["properties"])
    return {
        "top": SCENARIO,
        "case": SCENARIO["properties"]["cases"]["additionalProperties"],
        "codec": SCENARIO["properties"]["codecs"]["items"],
        "step": step,
        "comparison": comparison,
        "variable reference": definitions["variable_reference"],
        "ramp": definitions["step_ramp"]["properties"]["ramp"]["additionalProperties"],
        "wave": definitions["wave"],
        **{f"wave {shape}": definitions["wave"]["properties"][shape] for shape in WAVE_SHAPES_WITH_KEYS},
        "wave points file": definitions["points_file"],
        "input": SCENARIO["properties"]["inputs"]["additionalProperties"],
        "dither": definitions["overlay"],
        "expect_can": definitions["expect_can"],
        "expect_can j1939": definitions["expect_can_j1939"],
        "expect_can raw": definitions["expect_can_raw"],
        "expect_can signal": expect_can_signal,
        "parallel": definitions["parallel"],
        "parallel branch": definitions["parallel_branch"],
        "fault": definitions["can_fault"],
    }


def template_mappings() -> dict[str, dict]:
    definitions = SCENARIO_TEMPLATE["definitions"]
    return {
        "template top": SCENARIO_TEMPLATE,
        "template parameter": definitions["parameter_def"],
    }


def project_mappings() -> dict[str, dict]:
    return {
        "top": PROJECT,
        "paths": PROJECT["properties"]["paths"],
    }


def peer_mappings() -> dict[str, dict]:
    return {
        "peer top": PEER,
    }




# --- the files and the documents ------------------------------------------------------------------------------


def yaml_files() -> list[Path]:
    """The YAML files that people read as examples, and the ones the GUI server's tests give the launcher."""
    out: list[Path] = []
    for top in ("examples", "template", "gui/server/tests/configs"):
        out += [p for p in sorted((ROOT / top).rglob("*.yaml"))
                if not {"build", "tools", "node_modules"} & set(p.relative_to(ROOT).parts)]
    return out


def kind_of(data) -> str | None:
    if isinstance(data, dict):
        for key, schema in KINDS.items():
            if key in data:
                return schema
    return None




def english_name(path: Path) -> str:
    """The path of a page relative to ROOT, the Japanese page named as its English page."""
    name = path.relative_to(ROOT).as_posix()
    if name.startswith("docs/ja/"):
        return "docs/" + name[len("docs/ja/"):]
    return name[:-len("README.ja.md")] + "README.md" if name.endswith("README.ja.md") else name




def yaml_blocks(path: Path) -> list[tuple[int, str, str]]:
    """The ```yaml blocks of a document: (line of the fence, the line before the fence, the text)."""
    lines = path.read_text(encoding="utf-8").split("\n")
    out = []
    i = 0
    while i < len(lines):
        if lines[i].strip() == "```yaml":
            end = next(j for j in range(i + 1, len(lines)) if lines[j].strip() == "```")
            indent = len(lines[i]) - len(lines[i].lstrip())
            before = next((ln.strip() for ln in reversed(lines[:i]) if ln.strip()), "")
            out.append((i + 1, before, "\n".join(ln[indent:] for ln in lines[i + 1:end]) + "\n"))
            i = end
        i += 1
    return out


# The blocks of the documents that show a mistake the schema finds (the document says what the launcher says of it).
# The key is "<document>:<the line before the block>", the document named as its English page.
MISTAKES_IN_DOCUMENTS = {
    "docs/simulation-check.md:<!-- two-engines.yaml -->": ["participants/2: "],  # a key written wrongly
    "docs/scenario.md:<!-- throttle_mistakes.yaml -->": ["steps/4: "],  # near without tolerance
}


# --- samples --------------------------------------------------------------------------------------------------

# @EXE@ is an executable that exists (the launcher itself; such a participant is not asked what it is).
CONFIG_HEAD = "vehicle_sil_simulation: 3\nnetworks:\n  - { name: Body, kind: can }\n"
P = "participants:\n  - name: Tool\n    command: ['@EXE@']\n    describe: false\n"

# (what it shows, the text, "valid" | "invalid" | "check only": the launcher refuses it, the schema cannot tell)
CONFIG_SAMPLES = [
    ("the least", CONFIG_HEAD + P, "valid"),
    ("JSON", '{"vehicle_sil_simulation": 3, "networks": [], "participants": [{"name": "Tool", "command": ["@EXE@"], '
             '"describe": false}]}', "valid"),
    ("every key at the top",
     CONFIG_HEAD + P + "registry_uri: silkit://127.0.0.1:8500\ntime_step_ms: 10\n"
     "params: { idle_rpm: 800 }\nvariants: { demo: {} }\n", "valid"),
    ("capital booleans",
     CONFIG_HEAD + "participants:\n  - name: Tool\n    command: '@EXE@'\n"
     "    describe: False\n    required: TRUE\n    enabled: True\n    manual: false\n", "valid"),
    ("more milliseconds than there are", CONFIG_HEAD + P + "time_step_ms: 1000000000001\n", "invalid"),
    ("names that YAML 1.2 Core reads as strings (quoted numbers/booleans and YAML 1.1 words)",
     "vehicle_sil_simulation: 3\nnetworks:\n  - { name: \"7\", kind: lin }\n  - { name: \"true\", kind: ethernet }\n"
     "  - { name: on, kind: can }\n"
     "participants:\n  - name: \"12\"\n    command: ['@EXE@', --count, \"3\", --fast, \"true\", \"1.5\", '']\n"
     "    describe: false\n", "valid"),
    ("unquoted number as network name",
     "vehicle_sil_simulation: 3\nnetworks:\n  - { name: 7, kind: lin }\n" + P, "invalid"),
    ("unquoted boolean as network name",
     "vehicle_sil_simulation: 3\nnetworks:\n  - { name: true, kind: ethernet }\n" + P, "invalid"),
    ("unquoted number in command argument list",
     CONFIG_HEAD + "participants:\n  - name: Tool\n    command: ['@EXE@', --count, 3]\n    describe: false\n", "invalid"),
    ("every form of a variable mapping",
     CONFIG_HEAD + P + "    variables:\n      a.b: raw\n      a.c: { from: raw_c, scale: 0.1, offset: -40, unit: degC }\n"
     "      a.d: { from: raw_d, map: { P: 0, R: 1 } }\n      a.e: { absent: true }\n      a.f: { from: \"5\", unit: }\n"
     "      a.g: \"5\"\n", "valid"),
    ("unquoted number as variable mapping from",
     CONFIG_HEAD + P + "    variables:\n      a.f: { from: 5 }\n", "invalid"),
    ("variants",
     CONFIG_HEAD + P + "variants:\n  small:\n  medium: {}\n  \"7\":\n    participants:\n      Tool:\n"
     "        command: ['@EXE@', -v]\n        variables: { a.b: { absent: true } }\n        enabled: true\n"
     "    params: { idle_rpm: 650, name: \"a text\", on: true }\n", "valid"),
    ("an empty params", CONFIG_HEAD + P + "params: {}\n", "valid"),
    ("an unknown key at the top", CONFIG_HEAD + P + "stop_ms: 5\n", "invalid"),
    ("an unknown key of a network", "vehicle_sil_simulation: 3\nnetworks:\n  - { name: Body, kind: can, baud: 1 }\n" + P,
     "invalid"),
    ("an unknown key of a participant", CONFIG_HEAD + P + "    step: 5\n", "invalid"),
    ("an unknown key of a variable mapping", CONFIG_HEAD + P + "    variables: { a.b: { from: x, factor: 2 } }\n", "invalid"),
    ("an unknown key of a variant", CONFIG_HEAD + P + "variants: { small: { networks: [] } }\n", "invalid"),
    ("an unknown key of a variant's participant",
     CONFIG_HEAD + P + "variants: { small: { participants: { Tool: { step_ms: 5 } } } }\n", "invalid"),
    ("no format version", "networks: []\n" + P, "invalid"),
    ("another format version", CONFIG_HEAD.replace(": 3", ": 1") + P, "invalid"),
    ("old format version 2 in YAML", CONFIG_HEAD.replace(": 3", ": 2") + P, "invalid"),
    ("no networks", "vehicle_sil_simulation: 3\n" + P, "invalid"),
    ("no participants", CONFIG_HEAD, "invalid"),
    ("an empty participants", CONFIG_HEAD + "participants: []\n", "invalid"),
    ("a participant without a name", CONFIG_HEAD + "participants:\n  - command: ['@EXE@']\n    describe: false\n", "invalid"),
    ("a participant without a command", CONFIG_HEAD + "participants:\n  - name: Tool\n    describe: false\n", "invalid"),
    ("a manual describe: false participant without a command",
     CONFIG_HEAD + "participants:\n  - name: RemotePeer\n    describe: false\n    manual: true\n", "valid"),
    ("a manual describe: false participant with a non-existent remote command",
     CONFIG_HEAD + "participants:\n  - name: RemotePeer\n    command: [remote_only_peer, --uri, \"{registry_uri}\"]\n"
     "    describe: false\n    manual: true\n", "valid"),
    ("a manual describe: false participant with an empty command list",
     CONFIG_HEAD + "participants:\n  - name: RemotePeer\n    command: []\n    describe: false\n    manual: true\n", "invalid"),
    ("a manual describe: false participant with an empty command string",
     CONFIG_HEAD + "participants:\n  - name: RemotePeer\n    command: \"\"\n    describe: false\n    manual: true\n", "invalid"),
    ("a manual describe: true participant without a command",
     CONFIG_HEAD + "participants:\n  - name: RemotePeer\n    describe: true\n    manual: true\n", "invalid"),
    ("a manual participant (default describe) without a command",
     CONFIG_HEAD + "participants:\n  - name: RemotePeer\n    manual: true\n", "invalid"),
    ("a manual: false describe: false participant without a command",
     CONFIG_HEAD + "participants:\n  - name: RemotePeer\n    describe: false\n    manual: false\n", "invalid"),
    ("a manual participant with invalid manual and describe: false without a command",
     CONFIG_HEAD + "participants:\n  - name: RemotePeer\n    describe: false\n    manual: \"true\"\n", "invalid"),
    ("a manual: true participant with invalid describe without a command",
     CONFIG_HEAD + "participants:\n  - name: RemotePeer\n    describe: \"false\"\n    manual: true\n", "invalid"),
    ("a network without a kind", "vehicle_sil_simulation: 3\nnetworks:\n  - name: Body\n" + P, "invalid"),
    ("a kind there is not", CONFIG_HEAD.replace("can", "flexray") + P, "invalid"),
    ("a kind in capitals", CONFIG_HEAD.replace("can", "CAN") + P, "invalid"),
    ("a participant for testing", CONFIG_HEAD + P + "    role: test\n", "valid"),
    ("a bridge", CONFIG_HEAD + P + "    role: bridge\n", "valid"),
    ("a role there is not", CONFIG_HEAD + P + "    role: spy\n", "invalid"),
    ("a role in capitals", CONFIG_HEAD + P + "    role: Test\n", "invalid"),
    ("a role in a variant", CONFIG_HEAD + P + "variants: { small: { participants: { Tool: { role: test } } } }\n",
     "invalid"),
    ("a number in quotes", CONFIG_HEAD + P + 'time_step_ms: "1000"\n', "invalid"),
    ("a number with a fraction", CONFIG_HEAD + P + "time_step_ms: 1.5\n", "invalid"),
    ("zero milliseconds", CONFIG_HEAD + P + "time_step_ms: 0\n", "invalid"),
    ("a boolean in quotes", CONFIG_HEAD + P + '    manual: "true"\n', "invalid"),
    ("yes for a boolean", CONFIG_HEAD + P + "    manual: yes\n", "invalid"),
    ("a speed of 0", CONFIG_HEAD + P + "speed: 0\n", "invalid"),
    ("a speed that is a word", CONFIG_HEAD + P + "speed: fast\n", "invalid"),
    ("a registry without a port", CONFIG_HEAD + P + "registry_uri: silkit://localhost\n", "invalid"),
    ("networks as a mapping", "vehicle_sil_simulation: 3\nnetworks: { Body: can }\n" + P, "invalid"),
    ("an empty command", CONFIG_HEAD + "participants:\n  - name: Tool\n    command: []\n    describe: false\n", "invalid"),
    ("a placeholder without quotes",
     CONFIG_HEAD + "participants:\n  - name: Tool\n    command: ['@EXE@', {registry_uri}]\n    describe: false\n", "invalid"),
    ("an empty variants", CONFIG_HEAD + P + "variants: {}\n", "invalid"),
    ("a variant that is a text", CONFIG_HEAD + P + "variants: { small: yes }\n", "invalid"),
    ("a variant's name with -", CONFIG_HEAD + P + "variants: { -small: {} }\n", "invalid"),
    ("params without a value", CONFIG_HEAD + P + "params:\n", "invalid"),
    ("a parameter's name with -", CONFIG_HEAD + P + "params: { idle-rpm: 800 }\n", "invalid"),
    ("a parameter that is a list", CONFIG_HEAD + P + "params: { idle_rpm: [800] }\n", "invalid"),
    ("a parameter that uses a parameter", CONFIG_HEAD + P + "params: { idle_rpm: \"${other}\" }\n", "invalid"),
    ("a mapping without from", CONFIG_HEAD + P + "    variables: { a.b: { scale: 2 } }\n", "invalid"),
    ("absent with another key", CONFIG_HEAD + P + "    variables: { a.b: { absent: true, from: x } }\n", "invalid"),
    ("absent: false", CONFIG_HEAD + P + "    variables: { a.b: { absent: false } }\n", "invalid"),
    ("a scale of 0", CONFIG_HEAD + P + "    variables: { a.b: { from: x, scale: 0 } }\n", "invalid"),
    ("a map with a name for a text", CONFIG_HEAD + P + "    variables: { a.b: { from: x, map: { P: park } } }\n", "invalid"),
    ("scale together with map", CONFIG_HEAD + P + "    variables: { a.b: { from: x, scale: 1, map: { P: 0 } } }\n",
     "invalid"),
    ("offset together with map", CONFIG_HEAD + P + "    variables: { a.b: { from: x, offset: 0, map: { P: 0 } } }\n",
     "invalid"),
    ("an empty map", CONFIG_HEAD + P + "    variables: { a.b: { from: x, map: {} } }\n", "invalid"),
    # What the schema leaves to check.
    ("a key twice", CONFIG_HEAD + P + "time_step_ms: 10\ntime_step_ms: 20\n", "check only"),
    ("a name twice", CONFIG_HEAD + P + P.split("\n", 1)[1], "check only"),
    ("an executable that is not there", CONFIG_HEAD + P.replace("@EXE@", "no/such/executable"), "check only"),
    ("required: false with describe: true", CONFIG_HEAD + P.replace("describe: false", "required: false"), "check only"),
    ("a port out of range", CONFIG_HEAD + P + "registry_uri: silkit://127.0.0.1:70000\n", "check only"),
    ("a name that starts with -", CONFIG_HEAD + P.replace("Tool", "-Tool"), "check only"),
    ("a placeholder there is not", CONFIG_HEAD + P.replace("['@EXE@']", "['@EXE@', '{port}']"), "check only"),
    ("a variant of a participant there is not", CONFIG_HEAD + P + "variants: { small: { participants: { Door: {} } } }\n",
     "check only"),
    ("two names for one value", CONFIG_HEAD + P + "    variables: { a.b: { from: x, map: { P: 0, Q: 0 } } }\n",
     "check only"),
    ("network names, one that renames nothing and one quoted digit string",
     CONFIG_HEAD + "  - { name: Other, kind: can }\n" + P + "    network_names: { Body: CAN_1, Other: \"5\", Third: Third }\n", "valid"),
    ("network names with unquoted integer value",
     CONFIG_HEAD + "  - { name: Other, kind: can }\n" + P + "    network_names: { Body: CAN_1, Other: 5 }\n", "invalid"),
    ("network names of a variant",
     CONFIG_HEAD + P + "variants: { small: { participants: { Tool: { network_names: { Body: CAN_1 } } } } }\n", "valid"),
    ("a key of network_names with =", CONFIG_HEAD + P + "    network_names: { \"a=b\": CAN_1 }\n", "invalid"),
    ("a key of network_names that starts with -", CONFIG_HEAD + P + "    network_names: { \"-v\": CAN_1 }\n", "invalid"),
    ("an empty name in network_names", CONFIG_HEAD + P + "    network_names: { Body: \"\" }\n", "invalid"),
    ("a list as the executable's name of a network", CONFIG_HEAD + P + "    network_names: { Body: [CAN_1] }\n", "invalid"),
    ("network_names that is a list", CONFIG_HEAD + P + "    network_names: [Body]\n", "invalid"),
    ("a key of network_names that is not in networks", CONFIG_HEAD + P + "    network_names: { Bodi: CAN_1 }\n", "check only"),
    ("one name of the executable under two keys of network_names",
     CONFIG_HEAD + "  - { name: Other, kind: can }\n" + P + "    network_names: { Body: CAN_1, Other: CAN_1 }\n", "check only"),
    ("j1939 nodes in hexadecimal and in decimal, the ends of the ranges, an entry that changes nothing",
     CONFIG_HEAD + P + "    j1939_nodes:\n      - { network: Body, from: 0x00, address: 0xFE, identity_number: 2097151 }\n"
     "      - { network: Body, from: 254, address: 0, identity_number: 0, function_instance: 31, ecu_instance: 7 }\n"
     "      - { network: Body, from: 0x1f, function_instance: 0, ecu_instance: 0 }\n"
     "      - { network: Body, from: 0x21 }\n", "valid"),
    ("external of each kind that can be connected, EtherTypes in each form, the ends of the ranges",
     "vehicle_sil_simulation: 3\nnetworks:\n  - { name: C, kind: can, external: { bitrate: 1000000 } }\n"
     "  - { name: D, kind: can, external: { bitrate: 1 } }\n  - { name: E, external: {}, kind: can }\n"
     "  - name: F\n    kind: ethernet\n    external: { ethertypes: [0x88b5, 2048, \"0x86DD\", 0, 0xFFFF, \"0x1\"] }\n"
     "  - { name: G, kind: ethernet, external: { all_frames: true } }\n"
     "  - { name: H, kind: ethernet, external: { all_frames: false, ethertypes: [0x0800] } }\n" + P, "valid"),
    ("external in JSON, with an EtherType in hexadecimal as a text",
     '{"vehicle_sil_simulation": 3, "networks": [{"name": "E", "kind": "ethernet", "external": {"ethertypes": '
     '["0x88b5", 2048]}}], "participants": [{"name": "Tool", "command": "@EXE@", "describe": false}]}', "valid"),
    ("external of a lin network", "vehicle_sil_simulation: 3\nnetworks:\n  - { name: L, kind: lin, external: {} }\n" + P,
     "invalid"),
    ("an EtherType of a can network", CONFIG_HEAD.replace("can }", "can, external: { ethertypes: [0x88b5] } }") + P,
     "invalid"),
    ("a bit rate of an ethernet network", CONFIG_HEAD.replace("can }", "ethernet, external: { bitrate: 500000 } }") + P,
     "invalid"),
    ("where a network is connected, in the file",
     CONFIG_HEAD.replace("can }", "ethernet, external: { connect: eth0 } }") + P, "invalid"),
    ("a bit rate of 0", CONFIG_HEAD.replace("can }", "can, external: { bitrate: 0 } }") + P, "invalid"),
    ("a bit rate above the fastest CAN", CONFIG_HEAD.replace("can }", "can, external: { bitrate: 1000001 } }") + P,
     "invalid"),
    ("a bit rate in quotes", CONFIG_HEAD.replace("can }", "can, external: { bitrate: \"500000\" } }") + P, "invalid"),
    ("no EtherTypes", CONFIG_HEAD.replace("can }", "ethernet, external: { ethertypes: [] } }") + P, "invalid"),
    ("an EtherType above 0xFFFF", CONFIG_HEAD.replace("can }", "ethernet, external: { ethertypes: [0x10000] } }") + P,
     "invalid"),
    ("an EtherType in quotes above 0xFFFF",
     CONFIG_HEAD.replace("can }", "ethernet, external: { ethertypes: [\"0x10000\"] } }") + P, "invalid"),
    ("a decimal EtherType in quotes", CONFIG_HEAD.replace("can }", "ethernet, external: { ethertypes: [\"2048\"] } }") + P,
     "invalid"),
    ("an EtherType twice", CONFIG_HEAD.replace("can }", "ethernet, external: { ethertypes: [0x0800, 2048] } }") + P,
     "invalid"),
    ("all frames and EtherTypes",
     CONFIG_HEAD.replace("can }", "ethernet, external: { all_frames: true, ethertypes: [0x0800] } }") + P, "invalid"),
    ("external that is not a mapping", CONFIG_HEAD.replace("can }", "can, external: 500000 }") + P, "invalid"),
    ("j1939 nodes of a variant",
     CONFIG_HEAD + P + "variants: { small: { participants: { Tool: { j1939_nodes: [{ network: Body, address: 1 }] } } } }\n",
     "valid"),
    ("j1939 nodes that is a mapping", CONFIG_HEAD + P + "    j1939_nodes: { network: Body, address: 1 }\n", "invalid"),
    ("an entry of j1939_nodes without network", CONFIG_HEAD + P + "    j1939_nodes: [{ address: 1 }]\n", "invalid"),
    ("an address of 255", CONFIG_HEAD + P + "    j1939_nodes: [{ network: Body, address: 255 }]\n", "invalid"),
    ("an identity number above its range",
     CONFIG_HEAD + P + "    j1939_nodes: [{ network: Body, identity_number: 0x200000 }]\n", "invalid"),
    ("an ECU instance above its range", CONFIG_HEAD + P + "    j1939_nodes: [{ network: Body, ecu_instance: 8 }]\n", "invalid"),
    ("an address in quotes", CONFIG_HEAD + P + "    j1939_nodes: [{ network: Body, address: \"0x01\" }]\n", "invalid"),
    ("an address in hexadecimal with a capital X, which YAML reads as a text",
     CONFIG_HEAD + P + "    j1939_nodes: [{ network: Body, address: 0X01 }]\n", "invalid"),
    ("j1939 nodes with decimal, signed decimal, and lowercase hexadecimal integers",
     CONFIG_HEAD + P + "    j1939_nodes: [{ network: Body, from: 10, address: +1, identity_number: 0x08 }]\n", "valid"),
    ("an address in binary, which YAML reads as a text",
     CONFIG_HEAD + P + "    j1939_nodes: [{ network: Body, address: 0b11 }]\n", "invalid"),
    ("an address with an underscore, which YAML reads as a text",
     CONFIG_HEAD + P + "    j1939_nodes: [{ network: Body, address: 1_0 }]\n", "invalid"),
    ("an address in hexadecimal with a sign, which YAML reads as a text",
     CONFIG_HEAD + P + "    j1939_nodes: [{ network: Body, address: +0x10 }]\n", "invalid"),
    ("a network of j1939_nodes with =", CONFIG_HEAD + P + "    j1939_nodes: [{ network: \"a=b\", address: 1 }]\n",
     "invalid"),
    ("a network of j1939_nodes that is not in networks",
     CONFIG_HEAD + P + "    j1939_nodes: [{ network: Bodi, address: 1 }]\n", "check only"),
    ("two entries of j1939_nodes for one node",
     CONFIG_HEAD + P + "    j1939_nodes: [{ network: Body, from: 0, address: 1 }, { network: Body, from: 0x00, address: 2 }]\n",
     "check only"),
    ("can faults valid with and without controller",
     CONFIG_HEAD + P + "faults:\n"
     "  - { network: Body, participant: Tool, direction: both, from_ms: 0, until_ms: 100 }\n"
     "  - { network: Body, participant: Tool, controller: CAN1, direction: tx, from_ms: 20, until_ms: 200 }\n"
     "  - { network: Body, participant: Tool, direction: rx, from_ms: 50, until_ms: 150 }\n", "valid"),
    ("can faults empty list", CONFIG_HEAD + P + "faults: []\n", "valid"),
    ("can faults unknown key",
     CONFIG_HEAD + P + "faults: [{ network: Body, participant: Tool, direction: both, from_ms: 0, until_ms: 100, mode: x }]\n",
     "invalid"),
    ("can faults bad direction",
     CONFIG_HEAD + P + "faults: [{ network: Body, participant: Tool, direction: all, from_ms: 0, until_ms: 100 }]\n",
     "invalid"),
    ("can faults negative from_ms",
     CONFIG_HEAD + P + "faults: [{ network: Body, participant: Tool, direction: tx, from_ms: -1, until_ms: 100 }]\n",
     "invalid"),
    ("can faults zero until_ms",
     CONFIG_HEAD + P + "faults: [{ network: Body, participant: Tool, direction: tx, from_ms: 0, until_ms: 0 }]\n",
     "invalid"),
    ("can faults empty controller",
     CONFIG_HEAD + P + "faults: [{ network: Body, participant: Tool, controller: \"\", direction: tx, from_ms: 0, until_ms: 100 }]\n",
     "invalid"),
    ("can faults numeric network",
     CONFIG_HEAD + P + "faults: [{ network: 7, participant: Tool, direction: tx, from_ms: 0, until_ms: 100 }]\n",
     "invalid"),
    ("can faults missing participant",
     CONFIG_HEAD + P + "faults: [{ network: Body, direction: tx, from_ms: 0, until_ms: 100 }]\n",
     "invalid"),
    ("can faults inverted interval",
     CONFIG_HEAD + P + "faults: [{ network: Body, participant: Tool, direction: tx, from_ms: 200, until_ms: 100 }]\n",
     "check only"),
    ("can faults unknown network",
     CONFIG_HEAD + P + "faults: [{ network: MissingCAN, participant: Tool, direction: tx, from_ms: 0, until_ms: 100 }]\n",
     "check only"),
    ("network codecs string and mapping forms on CAN",
     "vehicle_sil_simulation: 3\nnetworks:\n"
     "  - name: Body\n    kind: can\n    codecs:\n"
     "      - codecs/j1939.yaml\n"
     "      - { file: codecs/bus.dbc }\n"
     "      - { file: codecs/raw.dbc, dbc_mode: raw }\n"
     "      - { file: codecs/pgn.dbc, dbc_mode: j1939 }\n"
     "      - { file: codecs/auto.dbc, dbc_mode: auto }\n"
     "  - { name: EmptyCan, kind: can, codecs: [] }\n" + P, "valid"),
    ("network codecs on ethernet network",
     "vehicle_sil_simulation: 3\nnetworks:\n  - { name: Eth, kind: ethernet, codecs: [bus.yaml] }\n" + P, "invalid"),
    ("network codecs on lin network",
     "vehicle_sil_simulation: 3\nnetworks:\n  - { name: Lin, kind: lin, codecs: [] }\n" + P, "invalid"),
    ("network codecs not a list",
     CONFIG_HEAD.replace("can }", "can, codecs: bus.yaml }") + P, "invalid"),
    ("network codecs empty string entry",
     CONFIG_HEAD.replace("can }", "can, codecs: [\"\"] }") + P, "invalid"),
    ("network codecs numeric entry",
     CONFIG_HEAD.replace("can }", "can, codecs: [123] }") + P, "invalid"),
    ("network codecs boolean entry",
     CONFIG_HEAD.replace("can }", "can, codecs: [true] }") + P, "invalid"),
    ("network codecs entry with newline",
     CONFIG_HEAD.replace("can }", "can, codecs: [\"a\\nb.yaml\"] }") + P, "invalid"),
    ("network codecs path escaping with ..",
     CONFIG_HEAD.replace("can }", "can, codecs: [\"../outside.yaml\"] }") + P, "invalid"),
    ("network codecs absolute path",
     CONFIG_HEAD.replace("can }", "can, codecs: [\"/tmp/outside.yaml\"] }") + P, "invalid"),
    ("network codecs backslash path",
     CONFIG_HEAD.replace("can }", "can, codecs: [\"codecs\\\\bus.yaml\"] }") + P, "invalid"),
    ("network codecs dot directory path",
     CONFIG_HEAD.replace("can }", "can, codecs: [\".\"] }") + P, "invalid"),
    ("network codecs trailing dot directory path",
     CONFIG_HEAD.replace("can }", "can, codecs: [\"sub/.\"] }") + P, "invalid"),
    ("network codecs mapping file with ..",
     CONFIG_HEAD.replace("can }", "can, codecs: [{ file: \"../outside.yaml\" }] }") + P, "invalid"),
    ("network codecs mapping without file",
     CONFIG_HEAD.replace("can }", "can, codecs: [{ dbc_mode: raw }] }") + P, "invalid"),
    ("network codecs bad dbc_mode",
     CONFIG_HEAD.replace("can }", "can, codecs: [{ file: bus.dbc, dbc_mode: J1939 }] }") + P, "invalid"),
    ("network codecs unknown key",
     CONFIG_HEAD.replace("can }", "can, codecs: [{ file: bus.dbc, mode: raw }] }") + P, "invalid"),
    ("participant peer reference using default name",
     CONFIG_HEAD + "participants:\n  - peer: peers/tool.yaml\n    describe: false\n", "valid"),
    ("participant peer reference with explicit name override",
     CONFIG_HEAD + "participants:\n  - peer: peers/tool.yaml\n    name: Tool2\n    describe: false\n", "valid"),
    ("participant peer reference mixed with direct entry",
     CONFIG_HEAD + "participants:\n  - peer: peers/tool.yaml\n    describe: false\n"
     "  - name: DirectTool\n    command: ['@EXE@']\n    describe: false\n", "valid"),
    ("participant peer reference together with command",
     CONFIG_HEAD + "participants:\n  - peer: peers/tool.yaml\n    command: ['@EXE@']\n    describe: false\n", "invalid"),
    ("participant peer empty string",
     CONFIG_HEAD + "participants:\n  - peer: \"\"\n    describe: false\n", "invalid"),
    ("participant peer directory dot",
     CONFIG_HEAD + "participants:\n  - peer: \".\"\n    describe: false\n", "invalid"),
    ("participant peer directory dotdot",
     CONFIG_HEAD + "participants:\n  - peer: \"..\"\n    describe: false\n", "invalid"),
    ("participant peer trailing slash",
     CONFIG_HEAD + "participants:\n  - peer: \"peers/\"\n    describe: false\n", "invalid"),
    ("participant peer non-string",
     CONFIG_HEAD + "participants:\n  - peer: 123\n    describe: false\n", "invalid"),
    ("variant command override on peer participant",
     CONFIG_HEAD + "participants:\n  - peer: peers/tool.yaml\n    describe: false\n"
     "variants: { small: { participants: { Tool: { command: ['@EXE@'] } } } }\n", "check only"),
]

PEER_SAMPLES = [
    ("peer minimal with array command", "vehicle_sil_peer: 1\nname: Tool\ncommand: ['@EXE@']\n", "valid"),
    ("peer minimal with string command", "vehicle_sil_peer: 1\nname: Tool\ncommand: '@EXE@'\n", "valid"),
    ("peer missing format version", "name: Tool\ncommand: ['@EXE@']\n", "invalid"),
    ("peer string format version", "vehicle_sil_peer: \"1\"\nname: Tool\ncommand: ['@EXE@']\n", "invalid"),
    ("peer wrong format version", "vehicle_sil_peer: 2\nname: Tool\ncommand: ['@EXE@']\n", "invalid"),
    ("peer unknown key", "vehicle_sil_peer: 1\nname: Tool\ncommand: ['@EXE@']\nstep_ms: 10\n", "invalid"),
    ("peer missing name", "vehicle_sil_peer: 1\ncommand: ['@EXE@']\n", "invalid"),
    ("peer missing command", "vehicle_sil_peer: 1\nname: Tool\n", "invalid"),
    ("peer empty command", "vehicle_sil_peer: 1\nname: Tool\ncommand: []\n", "invalid"),
    ("peer reserved name", "vehicle_sil_peer: 1\nname: SimulationController\ncommand: ['@EXE@']\n", "check only"),
    ("peer name starting with -", "vehicle_sil_peer: 1\nname: -Tool\ncommand: ['@EXE@']\n", "check only"),
    ("peer name containing dot", "vehicle_sil_peer: 1\nname: Tool.1\ncommand: ['@EXE@']\n", "check only"),
]

# For the two ECUs of examples/ecu_main: Engine.engine.throttle (real input, 0 to 100), Engine.engine.speed (integer
S = "vehicle_sil_scenario: 2\nsteps:\n"
SET = "  - set: { Engine.engine.throttle: 50 }\n"

SCENARIO_SAMPLES = [
    ("ECU variables across restart", S + "  - set: { Engine.engine.throttle: 60 }\n  - stop: Engine\n"
     "  - after_ms: 3000\n    start: Engine\n  - expect: { Engine.engine.throttle: 20 }\n", "valid"),
    ("ECU power cycle", S + "  - at_ms: 5000\n    stop: Engine\n  - after_ms: 3000\n    start: Engine\n", "valid"),
    ("start literal ECU only", S + "  - start: '${ecu}'\n", "invalid"),
    ("stop literal ECU only", S + "  - stop: '${ecu}'\n", "invalid"),
    ("start empty name", S + "  - start: ''\n", "invalid"),
    ("stop blank name", S + "  - stop: '   '\n", "invalid"),
    ("start control in name", S + '  - start: "A\\tB"\n', "invalid"),
    ("stop DEL in name", S + '  - stop: "A\\x7fB"\n', "invalid"),
    ("start must name an ECU", S + "  - start: [Engine]\n", "invalid"),
    ("start and stop together", S + "  - {start: Engine, stop: Engine}\n", "invalid"),
    ("stop with at_ms and after_ms", S + "  - {at_ms: 10, after_ms: 10, stop: Engine}\n", "invalid"),
    ("start with after_steps", S + "  - {after_steps: 1, start: Engine}\n", "invalid"),
    ("stop with within_ms", S + "  - {within_ms: 100, stop: Engine}\n", "invalid"),
    ("start inside parallel", S + "  - parallel: { branches: [{ steps: [{ start: Engine }] }] }\n", "invalid"),
    ("stop inside parallel", S + "  - parallel: { branches: [{ steps: [{ stop: Engine }] }] }\n", "invalid"),
    ("the least", S + SET, "valid"),
    ("JSON", '{"vehicle_sil_scenario": 2, "steps": [{"set": {"Engine.engine.throttle": 50}}]}', "valid"),
    ("every kind of step",
     "vehicle_sil_scenario: 2\nname: every kind\nsteps:\n  - at_ms: 0\n" + SET.replace("  - ", "    ") +
     "  - after_ms: 10\n    ramp: { Engine.engine.throttle: { to: 80, over_ms: 100, from: 20.5 } }\n"
     "  - expect: { Engine.engine.speed: { ge: 0, le: 100000, ne: -1 } }\n"
     "  - expect: { Engine.engine.speed: { gt: -1, lt: 1e6 } }\n    hold_for_ms: 20\n"
     "  - expect: { Engine.engine.speed: { near: 900, tolerance: 5000 }, Engine.engine.throttle: 80 }\n    within_ms: 50\n"
     "  - wait_until: { Dashboard.dashboard.engine_lost: false, Engine.ecu.connected: { eq: true } }\n    timeout_ms: 500\n",
     "valid"),
    ("every shape of a wave",
     S + SET +
     "  - wave: { Engine.engine.throttle: { sine: { amplitude: 5, period_ms: 200, phase_deg: 90 }, around: 50, for_ms: 400 } }\n"
     "  - wave: { Engine.engine.throttle: { triangle: { amplitude: 5, frequency_hz: 2.5 }, for_ms: 400 } }\n"
     "  - wave: { Engine.engine.throttle: { sawtooth: { amplitude: 5, period_ms: 200, falling: true }, for_ms: 400 } }\n"
     "  - wave: { Engine.engine.throttle: { square: { low: 20, high: 80, period_ms: 100, duty: 30, phase_deg: -90 }, for_ms: 400 } }\n"
     "  - wave: { Engine.engine.throttle: { square: { amplitude: 5, frequency_hz: 5 }, around: 50, for_ms: 400 },\n"
     "            Engine.ecu.connected: { square: { period_ms: 100 }, for_ms: 200 } }\n"
     "  - wave: { Engine.engine.throttle: { pulse: { value: 100, width_ms: 50 } }, Engine.ecu.connected: { pulse: { width_ms: 30 } } }\n"
     "  - wave: { Engine.engine.throttle: { noise: { amplitude: 2, hold_ms: 10, seed: 7 }, around: 50, for_ms: 100 } }\n"
     "  - wave: { Engine.engine.throttle: { noise: { amplitude: 2, hold_ms: 10, seed: 7, distribution: gaussian }, for_ms: 100 } }\n"
     "  - wave: { Engine.engine.throttle: { chirp: { amplitude: 5, from_hz: 1, to_hz: 10, sweep: log }, for_ms: 1000 } }\n"
     "  - wave: { Engine.engine.throttle: { chirp: { amplitude: 5, from_hz: 0, to_hz: 10 }, for_ms: 1000 } }\n"
     "  - wave: { Engine.engine.throttle: { lag: { from: 0, to: 80, tau_ms: 200, settle: true }, for_ms: 1000 } }\n"
     "  - wave: { Engine.ecu.connected: { chatter: { to: true, bounces: 3, interval_ms: 10 } },\n"
     "            Engine.engine.throttle: { chatter: { from: 0, to: 80, interval_ms: 20, seed: 4 }, for_ms: 100 } }\n"
     "  - wave: { Engine.engine.throttle: { points: [[0, 0], [100, 50], [400, 20]] }, Engine.ecu.connected: { points: [[0, false], [50, true]], interpolate: hold } }\n"
     "  - wave: { Engine.engine.throttle: { pulse: { value: 100, width_ms: 3 } } }\n    undersampled: ok\n",
     "valid"),
    ("parameters in a wave",
     S + "  - wave: { Engine.engine.throttle: { sine: { amplitude: \"${a}\", frequency_hz: \"${hz}\", phase_deg: \"${a}\" }, around: \"${mid}\", for_ms: \"${ms}\" } }\n"
     "  - wave: { Engine.engine.throttle: { points: [[0, \"${a}\"], [\"${ms}\", \"${mid}\"]], interpolate: \"${how}\" } }\n"
     "  - wave: { Engine.engine.throttle: { sawtooth: { amplitude: \"${a}\", period_ms: \"${ms}\", falling: \"${yes}\" }, around: \"${mid}\", for_ms: \"${ms}\" } }\n"
     "  - wave: { Engine.engine.throttle: { noise: { amplitude: \"${a}\", hold_ms: \"${ms}\", seed: \"${ms}\", distribution: \"${bell}\" }, around: \"${mid}\", for_ms: \"${ms}\" } }\n"
     "params: { a: 5, hz: 2, mid: 50, ms: 400, how: hold, yes: true, bell: gaussian }\n", "valid"),
    ("points from a CSV file",
     S + "  - wave: { Engine.engine.throttle: { points: { file: points.csv, value: throttle } },\n"
     "            Engine.ecu.connected: { points: { file: ./points.csv, value: connected, time: time, time_unit: ms } } }\n"
     "  - wave: { Engine.engine.throttle: { points: { file: \"${trace}\", value: \"${column}\", time_unit: \"${unit}\" } } }\n"
     "params: { trace: points.csv, column: throttle, unit: ms }\n", "valid"),
    ("a dither in the inputs and in a step",
     "vehicle_sil_scenario: 2\ninputs:\n"
     "  Engine.engine.throttle: { dither: { triangle: { amplitude: 2, period_ms: 40, phase_deg: 90 } }, undersampled: ok }\n"
     "steps:\n" + SET +
     "  - after_ms: 10\n    dither: { Engine.engine.throttle: none }\n"
     "  - dither: { Engine.engine.throttle: { sine: { amplitude: 1, frequency_hz: 5 } } }\n"
     "  - dither: { Engine.engine.throttle: { sawtooth: { amplitude: 1, period_ms: 100, falling: true } } }\n"
     "  - dither: { Engine.engine.throttle: { square: { amplitude: 1, period_ms: 100, duty: 30 } } }\n"
     "  - at_ms: 500\n    dither: { Engine.engine.throttle: { noise: { amplitude: \"${a}\", hold_ms: 2, seed: 7, distribution: gaussian } } }\n"
     "    undersampled: ok\n"
     "params: { a: 1 }\n", "valid"),
    ("JSON with a dither",
     '{"vehicle_sil_scenario": 2, "inputs": {"Engine.engine.throttle": {"dither": {"triangle": {"amplitude": 2, "period_ms": 40}}}}, '
     '"steps": [{"set": {"Engine.engine.throttle": 50}}, {"dither": {"Engine.engine.throttle": "none"}}]}', "valid"),
    ("end_ms 0 and positive", "vehicle_sil_scenario: 2\nend_ms: 500\nsteps:\n" + SET, "valid"),
    ("end_ms negative", "vehicle_sil_scenario: 2\nend_ms: -1\nsteps: []\n", "invalid"),
    ("end_ms as a float", "vehicle_sil_scenario: 2\nend_ms: 1.5\nsteps: []\n", "invalid"),
    ("a dither with a length", S + "  - dither: { Engine.engine.throttle: { triangle: { amplitude: 1, period_ms: 100 }, for_ms: 500 } }\n",
     "invalid"),
    ("a dither with a middle", S + "  - dither: { Engine.engine.throttle: { sine: { amplitude: 1, period_ms: 100 }, around: 50 } }\n",
     "invalid"),
    ("a dither of a shape that has a length", S + "  - dither: { Engine.engine.throttle: { pulse: { value: 1, width_ms: 50 } } }\n",
     "invalid"),
    ("a dither that is a square with low and high",
     S + "  - dither: { Engine.engine.throttle: { square: { low: 0, high: 1, period_ms: 100 } } }\n", "invalid"),
    ("a dither with two shapes",
     S + "  - dither: { Engine.engine.throttle: { sine: { amplitude: 1, period_ms: 100 }, noise: { amplitude: 1, hold_ms: 10, seed: 1 } } }\n",
     "invalid"),
    ("a dither that is off", S + "  - dither: { Engine.engine.throttle: off }\n", "invalid"),
    ("a dither step with a hold", S + "  - dither: { Engine.engine.throttle: none }\n    hold_for_ms: 10\n", "invalid"),
    ("an input with a clip", "vehicle_sil_scenario: 2\ninputs: { Engine.engine.throttle: { dither: { triangle: { amplitude: 1, "
                             "period_ms: 100 } }, clip: true } }\nsteps:\n" + SET, "invalid"),
    ("an input without a dither", "vehicle_sil_scenario: 2\ninputs: { Engine.engine.throttle: { undersampled: ok } }\nsteps:\n" + SET,
     "invalid"),
    ("an input whose dither is none", "vehicle_sil_scenario: 2\ninputs: { Engine.engine.throttle: { dither: none } }\nsteps:\n" + SET,
     "invalid"),
    ("a dither of a bool", S + "  - dither: { Engine.ecu.connected: { square: { amplitude: 1, period_ms: 100 } } }\n", "check only"),
    ("points from a file by an absolute path",
     S + "  - wave: { Engine.engine.throttle: { points: { file: /tmp/points.csv, value: throttle } } }\n", "invalid"),
    ("points from a file on a drive",
     S + "  - wave: { Engine.engine.throttle: { points: { file: 'C:/points.csv', value: throttle } } }\n", "invalid"),
    ("points from a file above the scenario",
     S + "  - wave: { Engine.engine.throttle: { points: { file: sub/../../points.csv, value: throttle } } }\n", "invalid"),
    ("points from a file with a backslash",
     S + "  - wave: { Engine.engine.throttle: { points: { file: 'sub\\points.csv', value: throttle } } }\n", "invalid"),
    ("points from a file without the column of the values",
     S + "  - wave: { Engine.engine.throttle: { points: { file: points.csv } } }\n", "invalid"),
    ("a time_unit there is not",
     S + "  - wave: { Engine.engine.throttle: { points: { file: points.csv, value: throttle, time_unit: min } } }\n", "invalid"),
    ("a wave without a shape", S + "  - wave: { Engine.engine.throttle: { for_ms: 100 } }\n", "invalid"),
    ("a wave with two shapes",
     S + "  - wave: { Engine.engine.throttle: { sine: { amplitude: 1, period_ms: 100 }, pulse: { value: 1, width_ms: 50 }, for_ms: 100 } }\n",
     "invalid"),
    ("an unknown shape", S + "  - wave: { Engine.engine.throttle: { cosine: { amplitude: 1, period_ms: 100 }, for_ms: 100 } }\n", "invalid"),
    ("an unknown key of a shape",
     S + "  - wave: { Engine.engine.throttle: { sine: { amplitude: 1, period_ms: 100, offset: 5 }, for_ms: 100 } }\n", "invalid"),
    ("a sine without for_ms", S + "  - wave: { Engine.engine.throttle: { sine: { amplitude: 1, period_ms: 100 } } }\n", "invalid"),
    ("a sine without a period", S + "  - wave: { Engine.engine.throttle: { sine: { amplitude: 1 }, for_ms: 100 } }\n", "invalid"),
    ("period_ms and frequency_hz",
     S + "  - wave: { Engine.engine.throttle: { sine: { amplitude: 1, period_ms: 100, frequency_hz: 10 }, for_ms: 100 } }\n", "invalid"),
    ("a period of 0", S + "  - wave: { Engine.engine.throttle: { sine: { amplitude: 1, period_ms: 0 }, for_ms: 100 } }\n", "invalid"),
    ("a frequency of 0", S + "  - wave: { Engine.engine.throttle: { sine: { amplitude: 1, frequency_hz: 0 }, for_ms: 100 } }\n", "invalid"),
    ("a negative amplitude", S + "  - wave: { Engine.engine.throttle: { sine: { amplitude: -1, period_ms: 100 }, for_ms: 100 } }\n", "invalid"),
    ("a duty over 100",
     S + "  - wave: { Engine.engine.throttle: { square: { low: 0, high: 1, period_ms: 100, duty: 150 }, for_ms: 100 } }\n", "invalid"),
    ("a noise without a seed", S + "  - wave: { Engine.engine.throttle: { noise: { amplitude: 1, hold_ms: 10 }, for_ms: 100 } }\n", "invalid"),
    ("a distribution there is not",
     S + "  - wave: { Engine.engine.throttle: { noise: { amplitude: 1, hold_ms: 10, seed: 1, distribution: normal }, for_ms: 100 } }\n", "invalid"),
    ("a pulse with for_ms", S + "  - wave: { Engine.engine.throttle: { pulse: { value: 1, width_ms: 50 }, for_ms: 100 } }\n", "invalid"),
    ("points with for_ms", S + "  - wave: { Engine.engine.throttle: { points: [[0, 1], [50, 2]], for_ms: 100 } }\n", "invalid"),
    ("a pulse with around", S + "  - wave: { Engine.engine.throttle: { pulse: { value: 1, width_ms: 50 }, around: 5 } }\n", "invalid"),
    ("a chirp from a negative frequency",
     S + "  - wave: { Engine.engine.throttle: { chirp: { amplitude: 1, from_hz: -1, to_hz: 2 }, for_ms: 100 } }\n", "invalid"),
    ("points with around", S + "  - wave: { Engine.engine.throttle: { points: [[0, 1], [50, 2]], around: 5 } }\n", "invalid"),
    ("a point with three numbers", S + "  - wave: { Engine.engine.throttle: { points: [[0, 1, 2], [50, 2]] } }\n", "invalid"),
    ("points that are a mapping", S + "  - wave: { Engine.engine.throttle: { points: { 0: 1, 50: 2 } } }\n", "invalid"),
    ("interpolate without points",
     S + "  - wave: { Engine.engine.throttle: { sine: { amplitude: 1, period_ms: 100 }, for_ms: 100, interpolate: hold } }\n", "invalid"),
    ("a lag with around", S + "  - wave: { Engine.engine.throttle: { lag: { to: 1, tau_ms: 100 }, around: 5, for_ms: 100 } }\n", "invalid"),
    ("a chatter with bounces and for_ms",
     S + "  - wave: { Engine.engine.throttle: { chatter: { to: 1, bounces: 2, interval_ms: 10 }, for_ms: 100 } }\n", "invalid"),
    ("a chatter with neither", S + "  - wave: { Engine.engine.throttle: { chatter: { to: 1, interval_ms: 10 } } }\n", "invalid"),
    ("undersampled that is not ok",
     S + "  - wave: { Engine.engine.throttle: { pulse: { value: 1, width_ms: 50 } } }\n    undersampled: true\n", "invalid"),
    ("undersampled with set", S + SET + "    undersampled: ok\n", "invalid"),
    ("parameters where values stand",
     "vehicle_sil_scenario: 2\nname: \"7\"\nparams: { pedal: 50, ms: 10, rpm: 900, far: 5000.5, on: true, empty: \"\" }\n"
     "steps:\n  - at_ms: ${ms}\n    set: { Engine.engine.throttle: \"${pedal}\", Engine.ecu.connected: \"${on}\" }\n"
     "  - after_ms: ${ms}\n    ramp: { Engine.engine.throttle: { to: \"${pedal}\", over_ms: \"${ms}\", from: \"${pedal}\" } }\n"
     "  - expect: { Engine.engine.speed: { near: \"${rpm}\", tolerance: \"${far}\" } }\n    within_ms: ${ms}\n"
     "  - expect: { Engine.engine.speed: { ge: 0 } }\n    hold_for_ms: ${ms}\n"
     "  - wait_until: { Engine.ecu.connected: \"${on}\" }\n    timeout_ms: ${ms}\n", "valid"),
    ("hexadecimal values of an integer",
     S + "  - expect: { Engine.engine.speed: { ge: 0x0, le: 0x1F40, ne: 0x7fffffffffffffff } }\n"
     "  - wait_until: { Engine.engine.speed: { near: \"${rpm}\", tolerance: 16 } }\n    timeout_ms: 5\n"
     "params: { rpm: 0x384 }\n", "valid"),
    ("only, and a parameter of the configuration",
     S + "  - after_ms: ${from_configuration}\n" + SET.replace("  - ", "    ") + "only: [small, \"7\"]\nparams: {}\n", "valid"),
    ("a step with a variable that is absent", S + SET + "  - expect: { Engine.engine.turbo: { le: 0.1 } }\n", "valid"),
    ("an expect beside a ramp and beside a wave",
     S + SET + "  - ramp: { Engine.engine.throttle: { to: 80, over_ms: 100 } }\n    expect: { Engine.engine.speed: { ge: 0 } }\n"
     "  - wave: { Engine.engine.throttle: { sine: { amplitude: 5, period_ms: 100 }, for_ms: 200 } }\n"
     "    expect: { Engine.engine.speed: { le: 100000 }, Engine.engine.turbo: { le: 0.1 } }\n", "valid"),
    ("an unknown key at the top", S + SET + "description: x\n", "invalid"),
    ("an unknown key of a step", S + SET + "    timeout: 5\n", "invalid"),
    ("an unknown comparison", S + "  - expect: { Engine.engine.speed: { min: 5 } }\n", "invalid"),
    ("an unknown key of a ramp", S + "  - ramp: { Engine.engine.throttle: { to: 5, over_ms: 10, step: 1 } }\n", "invalid"),
    ("no format version", "steps:\n" + SET, "invalid"),
    ("another format version", S.replace(": 2", ": 1") + SET, "invalid"),
    ("future format version", S.replace(": 2", ": 3") + SET, "invalid"),
    ("no steps", "vehicle_sil_scenario: 2\n", "invalid"),
    ("an empty steps", "vehicle_sil_scenario: 2\nsteps: []\n", "invalid"),
    ("a step that does nothing", S + "  - at_ms: 5\n", "invalid"),
    ("a step that does two things", S + SET + "    expect: { Engine.engine.speed: 0 }\n", "invalid"),
    ("at_ms and after_ms", S + "  - at_ms: 5\n    after_ms: 5\n" + SET.replace("  - ", "    "), "invalid"),
    ("wait_until without timeout_ms", S + "  - wait_until: { Engine.engine.speed: { ge: 0 } }\n", "invalid"),
    ("timeout_ms with expect", S + "  - expect: { Engine.engine.speed: { ge: 0 } }\n    timeout_ms: 5\n", "invalid"),
    ("within_ms with set", S + SET + "    within_ms: 5\n", "invalid"),
    ("within_ms with an expect beside a ramp",
     S + SET + "  - ramp: { Engine.engine.throttle: { to: 80, over_ms: 100 } }\n    expect: { Engine.engine.speed: { ge: 0 } }\n"
     "    within_ms: 5\n", "invalid"),
    ("hold_for_ms with an expect beside a wave",
     S + SET + "  - wave: { Engine.engine.throttle: { sine: { amplitude: 5, period_ms: 100 }, for_ms: 200 } }\n"
     "    expect: { Engine.engine.speed: { ge: 0 } }\n    hold_for_ms: 5\n", "invalid"),
    ("an expect beside a wait_until",
     S + "  - wait_until: { Engine.engine.speed: { ge: 0 } }\n    timeout_ms: 5\n    expect: { Engine.engine.speed: { ge: 0 } }\n",
     "invalid"),
    ("hold_for_ms with wait_until",
     S + "  - wait_until: { Engine.engine.speed: { ge: 0 } }\n    timeout_ms: 5\n    hold_for_ms: 5\n", "invalid"),
    ("within_ms and hold_for_ms",
     S + "  - expect: { Engine.engine.speed: { ge: 0 } }\n    within_ms: 5\n    hold_for_ms: 5\n", "invalid"),
    ("a time in quotes", S + "  - at_ms: \"5\"\n" + SET.replace("  - ", "    "), "invalid"),
    ("a negative time", S + "  - after_ms: -1\n" + SET.replace("  - ", "    "), "invalid"),
    ("after_steps on set, ramp, wave, and with parameter",
     "vehicle_sil_scenario: 2\nparams: { n: 2 }\nsteps:\n"
     "  - at_ms: 3\n    set: { Engine.engine.throttle: 50 }\n"
     "  - after_steps: 0\n    set: { Engine.engine.throttle: 60 }\n"
     "  - after_steps: 1\n    ramp: { Engine.engine.throttle: { to: 80, over_ms: 50 } }\n"
     "  - after_steps: \"${n}\"\n    wave: { Engine.engine.throttle: { pulse: { value: 20, width_ms: 20 } } }\n",
     "valid"),
    ("after_steps negative", S + "  - after_steps: -1\n" + SET.replace("  - ", "    "), "invalid"),
    ("after_steps float", S + "  - after_steps: 1.5\n" + SET.replace("  - ", "    "), "invalid"),
    ("after_steps bool", S + "  - after_steps: true\n" + SET.replace("  - ", "    "), "invalid"),
    ("after_steps quoted string", S + "  - after_steps: \"1\"\n" + SET.replace("  - ", "    "), "invalid"),
    ("after_steps int64 overflow", S + "  - after_steps: 9223372036854775808\n" + SET.replace("  - ", "    "), "invalid"),
    ("after_steps with at_ms", S + "  - at_ms: 10\n    after_steps: 1\n" + SET.replace("  - ", "    "), "invalid"),
    ("after_steps with after_ms", S + "  - after_ms: 10\n    after_steps: 1\n" + SET.replace("  - ", "    "), "invalid"),
    ("after_steps with at_ms and after_ms",
     S + "  - at_ms: 10\n    after_ms: 10\n    after_steps: 1\n" + SET.replace("  - ", "    "), "invalid"),
    ("after_steps on dither",
     S + "  - after_steps: 1\n    dither: { Engine.engine.throttle: none }\n", "invalid"),
    ("after_steps on expect",
     S + "  - after_steps: 1\n    expect: { Engine.engine.speed: { ge: 0 } }\n", "invalid"),
    ("after_steps on wait_until",
     S + "  - after_steps: 1\n    wait_until: { Engine.engine.speed: { ge: 0 } }\n    timeout_ms: 10\n", "invalid"),
    ("after_steps on expect_can",
     S + "  - after_steps: 1\n    expect_can: { network: J1939_CAN, j1939: { pgn: 0xF004 }, match: first }\n    within_ms: 10\n", "invalid"),
    ("after_steps on template call",
     S + "  - after_steps: 1\n    template: templates/noop.yaml\n", "invalid"),
    ("after_steps with mixed periods",
     S + "  - after_steps: 1\n    set: { Engine.engine.throttle: 50, Dashboard.ecu.connected: true }\n", "check only"),
    ("after_steps multiplication overflow",
     S + "  - after_steps: 100000000001\n" + SET.replace("  - ", "    "), "check only"),
    ("a timeout of 0", S + "  - wait_until: { Engine.engine.speed: { ge: 0 } }\n    timeout_ms: 0\n", "invalid"),
    ("an empty set", S + "  - set: {}\n", "invalid"),
    ("a set that is a list", S + "  - set: [Engine.engine.throttle, 50]\n", "invalid"),
    ("a value that is a list", S + "  - set: { Engine.engine.throttle: [50] }\n", "invalid"),
    ("a value that is empty", S + "  - set: { Engine.engine.throttle: }\n", "invalid"),
    ("a variable without its participant", S + "  - set: { throttle: 50 }\n", "invalid"),
    ("a ramp without to", S + "  - ramp: { Engine.engine.throttle: { over_ms: 10 } }\n", "invalid"),
    ("a ramp without over_ms", S + "  - ramp: { Engine.engine.throttle: { to: 10 } }\n", "invalid"),
    ("a ramp to a value", S + "  - ramp: { Engine.engine.throttle: 10 }\n", "invalid"),
    ("a ramp to a text", S + "  - ramp: { Engine.engine.throttle: { to: full, over_ms: 10 } }\n", "invalid"),
    ("near without tolerance", S + "  - expect: { Engine.engine.speed: { near: 5 } }\n", "invalid"),
    ("tolerance without near", S + "  - expect: { Engine.engine.speed: { ge: 5, tolerance: 1 } }\n", "invalid"),
    ("a negative tolerance", S + "  - expect: { Engine.engine.speed: { near: 5, tolerance: -1 } }\n", "invalid"),
    ("nothing to compare with", S + "  - expect: { Engine.engine.speed: {} }\n", "invalid"),
    ("a parameter in a text", S + "  - at_ms: \"${ms} ms\"\n" + SET.replace("  - ", "    ") + "params: { ms: 5 }\n",
     "invalid"),
    ("an empty only", S + SET + "only: []\n", "invalid"),
    ("samples as the ECUs send them", S + SET + "samples: as_sent\n", "valid"),
    ("samples of every step", S + SET + "samples: every_step\n", "valid"),
    ("samples with another word", S + SET + "samples: often\n", "invalid"),
    ("only that is a text", S + SET + "only: small\n", "invalid"),
    ("a parameter that uses a parameter", S + SET + "params: { a: \"${b}\" }\n", "invalid"),
    ("a parameter's name with a digit first", S + SET + "params: { 1st: 5 }\n", "invalid"),
    ("step name on every kind of step with interpolation",
     "vehicle_sil_scenario: 2\nparams: { p: 50, phase: 'init' }\nsteps:\n"
     "  - name: \"apply ${p}%\"\n    set: { Engine.engine.throttle: 50 }\n"
     "  - name: \"1\"\n    ramp: { Engine.engine.throttle: { to: 80, over_ms: 100 } }\n"
     "  - name: \"${phase} wave\"\n    wave: { Engine.engine.throttle: { sine: { amplitude: 5, period_ms: 100 }, for_ms: 200 } }\n"
     "  - name: \"dither step\"\n    dither: { Engine.engine.throttle: { triangle: { amplitude: 1, period_ms: 100 } } }\n"
     "  - name: \"wait speed\"\n    wait_until: { Engine.engine.speed: { ge: 0 } }\n    timeout_ms: 100\n"
     "  - name: \"check speed\"\n    expect: { Engine.engine.speed: { ge: 0 } }\n", "valid"),
    ("step name that is empty", S + "  - name: \"\"\n" + SET.replace("  - ", "    "), "invalid"),
    ("step name that is spaces only", S + "  - name: \"   \"\n" + SET.replace("  - ", "    "), "invalid"),
    ("step name with a newline", S + "  - name: \"a\\nb\"\n" + SET.replace("  - ", "    "), "invalid"),
    ("step name with a trailing newline", S + "  - name: \"abc\\n\"\n" + SET.replace("  - ", "    "), "invalid"),
    ("step name as a block scalar with trailing newline", S + "  - name: |\n      hello\n" + SET.replace("  - ", "    "), "invalid"),
    ("step name with ideographic space only", S + "  - name: \"\u3000\"\n" + SET.replace("  - ", "    "), "invalid"),
    ("step name with non-breaking space only", S + "  - name: \"\u00a0\"\n" + SET.replace("  - ", "    "), "invalid"),
    ("step name with non-whitespace around ideographic space", S + "  - name: \"a\u3000b\"\n" + SET.replace("  - ", "    "), "valid"),
    ("step name that is null", S + "  - name: \n" + SET.replace("  - ", "    "), "invalid"),
    # What the schema leaves to check.
    ("step name interpolated to empty", S + "  - name: \"${empty}\"\n" + SET.replace("  - ", "    ") + "params: { empty: \"\" }\n", "check only"),
    ("step name with undefined parameter", S + "  - name: \"${missing}\"\n" + SET.replace("  - ", "    "), "check only"),
    ("step name with invalid parameter syntax", S + "  - name: \"bad ${1x}\"\n" + SET.replace("  - ", "    "), "check only"),
    ("step name with unclosed parameter", S + "  - name: \"unclosed ${x\"\n" + SET.replace("  - ", "    "), "check only"),
    ("a key twice", S + SET + "name: a\nname: b\n", "check only"),
    ("a variable there is not", S + "  - set: { Engine.engine.pedal: 50 }\n", "check only"),
    ("a participant there is not", S + "  - set: { Motor.engine.throttle: 50 }\n", "check only"),
    ("a value out of the range", S + "  - set: { Engine.engine.throttle: 500 }\n", "check only"),
    ("a value of the wrong type", S + "  - set: { Engine.ecu.connected: 1 }\n", "check only"),
    ("a number in quotes for a value", S + "  - set: { Engine.engine.throttle: \"50\" }\n", "check only"),
    ("writing an output", S + "  - set: { Engine.engine.speed: 50 }\n", "check only"),
    ("ge of a bool", S + "  - expect: { Engine.ecu.connected: { ge: true } }\n", "check only"),
    ("a ramp of a bool", S + "  - ramp: { Engine.ecu.connected: { to: 1, over_ms: 10 } }\n", "check only"),
    ("a sine of a bool", S + "  - wave: { Engine.ecu.connected: { sine: { amplitude: 1, period_ms: 100 }, for_ms: 100 } }\n", "check only"),
    ("a wave that leaves the range",
     S + "  - wave: { Engine.engine.throttle: { sine: { amplitude: 10, period_ms: 100 }, around: 95, for_ms: 100 } }\n", "check only"),
    ("a square with low and no high",
     S + "  - wave: { Engine.engine.throttle: { square: { low: 1, period_ms: 100 }, for_ms: 100 } }\n", "check only"),
    ("a square of a bool with low and high",
     S + "  - wave: { Engine.ecu.connected: { square: { low: 0, high: 1, period_ms: 100 }, for_ms: 100 } }\n", "check only"),
    ("a log chirp from 0 Hz",
     S + "  - wave: { Engine.engine.throttle: { chirp: { amplitude: 1, from_hz: 0, to_hz: 2, sweep: log }, for_ms: 100 } }\n", "check only"),
    ("points whose times do not go up", S + "  - wave: { Engine.engine.throttle: { points: [[0, 1], [50, 2], [50, 3]] } }\n", "check only"),
    ("points that end at 0", S + "  - wave: { Engine.engine.throttle: { points: [[0, 1]] } }\n", "check only"),
    ("a wave of an output", S + "  - wave: { Engine.engine.speed: { pulse: { value: 1, width_ms: 50 } } }\n", "check only"),
    ("at_ms before the step before", S + "  - at_ms: 50\n" + SET.replace("  - ", "    ") + "  - at_ms: 10\n" +
     SET.replace("  - ", "    "), "check only"),
    ("at_ms after a step that waits",
     S + "  - wait_until: { Engine.engine.speed: { ge: 0 } }\n    timeout_ms: 5\n  - at_ms: 100\n" +
     SET.replace("  - ", "    "), "check only"),
    ("a parameter without a value", S + "  - at_ms: ${ms}\n" + SET.replace("  - ", "    "), "check only"),
    ("a parameter of the wrong type", S + "  - at_ms: ${ms}\n" + SET.replace("  - ", "    ") + "params: { ms: soon }\n",
     "check only"),
    ("points from a file that is not there",
     S + "  - wave: { Engine.engine.throttle: { points: { file: none.csv, value: throttle } } }\n", "check only"),
    ("points from a column that is not there",
     S + "  - wave: { Engine.engine.throttle: { points: { file: points.csv, value: speed } } }\n", "check only"),
    ("hexadecimal of a real", S + "  - set: { Engine.engine.throttle: 0x10 }\n", "valid"),
    ("uppercase hexadecimal of a real in a ramp", S + "  - ramp: { Engine.engine.throttle: { to: 0X10, over_ms: 10 } }\n", "check only"),
    ("a negative hexadecimal", S + "  - expect: { Engine.engine.speed: { ge: -0x1 } }\n", "check only"),
    ("hexadecimal in quotes", S + "  - expect: { Engine.engine.speed: \"0x10\" }\n", "check only"),
    ("only with a variant there is not", S + SET + "only: [large]\n", "check only"),
    ("a template call with params and name",
     S + "  - name: call noop\n    template: templates/noop.yaml\n    params: { ms: 20, label: \"go\" }\n", "valid"),
    ("a template call with ${...} in template path",
     S + "  - template: \"templates/${name}.yaml\"\n", "invalid"),
    ("a template call with .. in root scenario",
     S + "  - template: ../outside.yaml\n", "invalid"),
    ("a template call with params on a set step",
     S + SET + "    params: { ms: 20 }\n", "invalid"),
    ("a template file passed as scenario",
     "vehicle_sil_scenario_template: 2\nsteps:\n" + SET, "invalid"),
    ("named cases with params and only",
     "vehicle_sil_scenario: 2\nparams: { val: 10 }\ncases:\n"
     "  無負荷: { params: { val: 20 } }\n"
     "  定格: { only: [small], params: { val: 50 } }\n"
     "  \"-10C\": { params: { val: 30 } }\n"
     "steps:\n  - set: { Engine.engine.throttle: \"${val}\" }\n",
     "valid"),
    ("empty cases", S + SET + "cases: {}\n", "invalid"),
    ("case starting with --", S + SET + "cases: { \"--bad\": {} }\n", "invalid"),
    ("empty case name", S + SET + "cases: { \"\": {} }\n", "invalid"),
    ("case name with trailing newline", S + SET + "cases: { \"a\\n\": {} }\n", "invalid"),
    ("case name with control char", S + SET + "cases: { \"a\\nb\": {} }\n", "invalid"),
    ("case value null", S + SET + "cases: { a: }\n", "invalid"),
    ("unknown key in case", S + SET + "cases: { a: { steps: [] } }\n", "invalid"),
    ("case param referencing another param", S + SET + "cases: { a: { params: { x: \"${y}\" } } }\n", "invalid"),
    ("case only with variant not in config", S + SET + "cases: { a: { only: [large] } }\n", "check only"),
    ("empty intersection of scenario only and case only",
     S + SET + "only: [small]\ncases: { a: { only: [\"7\"] } }\n", "check only"),
    ("points file with double slash",
     S + "  - wave: { Engine.engine.throttle: { points: { file: traces//points.csv, value: throttle } } }\n", "invalid"),
    ("points file with trailing slash",
     S + "  - wave: { Engine.engine.throttle: { points: { file: traces/, value: throttle } } }\n", "invalid"),
    ("YAML 1.2 leading dot float", S + "  - set: { Engine.engine.throttle: .5 }\n", "valid"),
    ("YAML 1.2 plus float", S + "  - set: { Engine.engine.throttle: +1.5 }\n", "valid"),
    ("YAML 1.2 plus int", S + "  - set: { Engine.engine.throttle: +5 }\n", "valid"),
    ("YAML 1.2 octal int", S + "  - set: { Engine.engine.throttle: 0o7 }\n", "check only"),
    ("comparing variables with all operators and shorthand",
     "vehicle_sil_scenario: 2\nparams: { tol: 25 }\nsteps:\n" + SET +
     "  - expect: { Dashboard.dashboard.engine_speed: { variable: Engine.engine.speed } }\n"
     "  - expect: { Dashboard.dashboard.engine_speed: { eq: { variable: Engine.engine.speed }, ne: -1 } }\n"
     "  - expect: { Dashboard.dashboard.engine_speed: { ge: { variable: Engine.engine.throttle }, le: { variable: Engine.engine.speed } } }\n"
     "    hold_for_ms: 20\n"
     "  - expect: { Dashboard.dashboard.engine_speed: { gt: { variable: Engine.engine.throttle }, lt: { variable: Engine.engine.speed } } }\n"
     "    within_ms: 50\n"
     "  - expect: { Dashboard.dashboard.engine_speed: { near: { variable: Engine.engine.speed }, tolerance: \"${tol}\" } }\n"
     "  - wait_until: { Dashboard.dashboard.engine_lost: { ne: { variable: Engine.ecu.connected } } }\n"
     "    timeout_ms: 100\n"
     "  - ramp: { Engine.engine.throttle: { to: 40, over_ms: 100 } }\n"
     "    expect: { Dashboard.dashboard.engine_speed: { le: { variable: Engine.engine.speed } } }\n"
     "  - wave: { Engine.engine.throttle: { sine: { amplitude: 5, period_ms: 100 }, around: 40, for_ms: 100 } }\n"
     "    expect: { Dashboard.dashboard.engine_speed: { near: { variable: Engine.engine.speed }, tolerance: 500 } }\n",
     "valid"),
    ("variable reference without participant dot",
     S + "  - expect: { Dashboard.dashboard.engine_speed: { variable: speed } }\n", "invalid"),
    ("variable reference with parameter",
     S + "  - expect: { Dashboard.dashboard.engine_speed: { variable: \"${rhs}\" } }\nparams: { rhs: Engine.engine.speed }\n",
     "invalid"),
    ("variable reference with interpolated parameter",
     S + "  - expect: { Dashboard.dashboard.engine_speed: { variable: \"Engine.${rhs}\" } }\nparams: { rhs: engine.speed }\n",
     "invalid"),
    ("variable reference as unquoted number",
     S + "  - expect: { Dashboard.dashboard.engine_speed: { variable: 1.5 } }\n", "invalid"),
    ("variable and tolerance mixed at top",
     S + "  - expect: { Dashboard.dashboard.engine_speed: { variable: Engine.engine.speed, tolerance: 5 } }\n", "invalid"),
    ("variable and operator mixed",
     S + "  - expect: { Dashboard.dashboard.engine_speed: { eq: 5, variable: Engine.engine.speed } }\n", "invalid"),
    ("near with tolerance inside variable mapping",
     S + "  - expect: { Dashboard.dashboard.engine_speed: { near: { variable: Engine.engine.speed, tolerance: 5 }, tolerance: 5 } }\n",
     "invalid"),
    ("empty variable reference mapping",
     S + "  - expect: { Dashboard.dashboard.engine_speed: { eq: {} } }\n", "invalid"),
    ("bare dotted variable name in condition",
     S + "  - expect: { Dashboard.dashboard.engine_speed: Engine.engine.speed }\n", "check only"),
    ("comparing a variable with itself",
     S + "  - expect: { Engine.engine.speed: { variable: Engine.engine.speed } }\n", "check only"),
    ("comparing incompatible variable types",
     S + "  - expect: { Engine.ecu.connected: { eq: { variable: Engine.engine.speed } } }\n", "check only"),
    ("ordered comparison of bool variables",
     S + "  - expect: { Dashboard.dashboard.engine_lost: { ge: { variable: Engine.ecu.connected } } }\n", "check only"),
    ("scenario can faults valid",
     "vehicle_sil_scenario: 2\nfaults:\n"
     "  - { network: J1939_CAN, participant: Engine, direction: tx, from_ms: 0, until_ms: 100 }\n"
     "  - { network: J1939_CAN, participant: Dashboard, controller: J1939_CAN, direction: rx, from_ms: 50, until_ms: 200 }\n"
     "steps:\n" + SET, "valid"),
    ("scenario can faults empty list", "vehicle_sil_scenario: 2\nfaults: []\nsteps:\n" + SET, "valid"),
    ("scenario can faults bad direction",
     "vehicle_sil_scenario: 2\nfaults: [{ network: J1939_CAN, participant: Engine, direction: TX, from_ms: 0, until_ms: 100 }]\nsteps:\n" + SET,
     "invalid"),
    ("scenario can faults inverted interval",
     "vehicle_sil_scenario: 2\nfaults: [{ network: J1939_CAN, participant: Engine, direction: both, from_ms: 100, until_ms: 100 }]\nsteps:\n" + SET,
     "check only"),
    ("scenario codecs and expect_can J1939 and Raw CAN valid",
     "vehicle_sil_scenario: 2\n"
     "codecs:\n"
     "  - { network: J1939_CAN, file: codecs/test.yaml }\n"
     "  - { network: J1939_CAN, file: codecs/extra.yaml, dbc_mode: j1939 }\n"
     "params: { net: J1939_CAN, msg: SpeedResp, sa: 0x10, da: 0x20, mode: any, rpm: 3469, tol: 5, win: 50, ext: true }\n"
     "steps:\n" + SET +
     "  - name: j1939 signal assertions\n"
     "    within_ms: 50\n"
     "    expect_can:\n"
     "      network: J1939_CAN\n"
     "      j1939: { message: SpeedResp, pgn: 0xEF00, sa: 0x10, da: 0x20 }\n"
     "      match: any\n"
     "      expect:\n"
     "        Speed: { near: 3469, tolerance: 5, ge: 0, le: 8000, gt: -1, lt: 9000, ne: 0 }\n"
     "        Mode: On\n"
     "  - within_ms: 50\n"
     "    expect_can:\n"
     "      network: J1939_CAN\n"
     "      j1939: { message: SpeedResp, sa: 0 }\n"
     "      match: first\n"
     "      expect:\n"
     "        Speed: { special: parameter_specific }\n"
     "        Mode: { state: not_available }\n"
     "  - within_ms: 50\n"
     "    expect_can:\n"
     "      network: J1939_CAN\n"
     "      j1939: { pgn: 0xEF00, sa: 0xFF, da: 0xFF }\n"
     "      match: first\n"
     "  - within_ms: 50\n"
     "    expect_can:\n"
     "      network: J1939_CAN\n"
     "      raw: { message: RawStd11, id: 0x123, extended: false }\n"
     "      match: first\n"
     "      expect: { Counter: 42 }\n"
     "  - within_ms: 50\n"
     "    expect_can:\n"
     "      network: J1939_CAN\n"
     "      raw: { message: RawExt29, id: 0x123456, extended: \"${ext}\" }\n"
     "      match: any\n"
     "      expect: { Torque: { eq: 12.5 } }\n"
     "  - within_ms: 50\n"
     "    expect_can:\n"
     "      network: J1939_CAN\n"
     "      raw: { id: 0x1FFFFFFF, extended: true }\n"
     "      match: any\n"
     "  - within_ms: \"${win}\"\n"
     "    expect_can:\n"
     "      network: \"${net}\"\n"
     "      j1939: { message: \"${msg}\", sa: \"${sa}\", da: \"${da}\" }\n"
     "      match: \"${mode}\"\n"
     "      expect: { Speed: { near: \"${rpm}\", tolerance: \"${tol}\" } }\n", "valid"),
    ("scenario codecs empty list",
     "vehicle_sil_scenario: 2\ncodecs: []\nsteps:\n" + SET, "valid"),
    ("scenario codecs not a list",
     "vehicle_sil_scenario: 2\ncodecs: { network: J1939_CAN, file: codecs/test.yaml }\nsteps:\n" + SET, "invalid"),
    ("scenario codecs string shorthand not allowed",
     "vehicle_sil_scenario: 2\ncodecs: [codecs/test.yaml]\nsteps:\n" + SET, "invalid"),
    ("scenario codecs missing network",
     "vehicle_sil_scenario: 2\ncodecs: [{ file: codecs/test.yaml }]\nsteps:\n" + SET, "invalid"),
    ("scenario codecs numeric network",
     "vehicle_sil_scenario: 2\ncodecs: [{ network: 7, file: codecs/test.yaml }]\nsteps:\n" + SET, "invalid"),
    ("scenario codecs boolean network",
     "vehicle_sil_scenario: 2\ncodecs: [{ network: true, file: codecs/test.yaml }]\nsteps:\n" + SET, "invalid"),
    ("scenario codecs missing file",
     "vehicle_sil_scenario: 2\ncodecs: [{ network: J1939_CAN }]\nsteps:\n" + SET, "invalid"),
    ("scenario codecs invalid dbc_mode",
     "vehicle_sil_scenario: 2\ncodecs: [{ network: J1939_CAN, file: codecs/test.yaml, dbc_mode: bad }]\nsteps:\n" + SET, "invalid"),
    ("scenario codecs file with ..",
     "vehicle_sil_scenario: 2\ncodecs: [{ network: J1939_CAN, file: ../codecs/test.yaml }]\nsteps:\n" + SET, "invalid"),
    ("scenario codecs absolute file path",
     "vehicle_sil_scenario: 2\ncodecs: [{ network: J1939_CAN, file: /tmp/test.yaml }]\nsteps:\n" + SET, "invalid"),
    ("scenario codecs dot directory path",
     "vehicle_sil_scenario: 2\ncodecs: [{ network: J1939_CAN, file: \".\" }]\nsteps:\n" + SET, "invalid"),
    ("scenario codecs trailing dot directory path",
     "vehicle_sil_scenario: 2\ncodecs: [{ network: J1939_CAN, file: \"sub/.\" }]\nsteps:\n" + SET, "invalid"),
    ("scenario codecs unknown key",
     "vehicle_sil_scenario: 2\ncodecs: [{ network: J1939_CAN, file: codecs/test.yaml, extra: 1 }]\nsteps:\n" + SET, "invalid"),
    ("expect_can missing within_ms",
     S + "  - expect_can: { network: J1939_CAN, j1939: { pgn: 0xEF00 }, match: first }\n", "invalid"),
    ("expect_can with zero within_ms",
     S + "  - within_ms: 0\n    expect_can: { network: J1939_CAN, j1939: { pgn: 0xEF00 }, match: first }\n", "invalid"),
    ("expect_can with hold_for_ms",
     S + "  - within_ms: 50\n    hold_for_ms: 10\n    expect_can: { network: J1939_CAN, j1939: { pgn: 0xEF00 }, match: first }\n", "invalid"),
    ("expect_can missing network",
     S + "  - within_ms: 50\n    expect_can: { j1939: { pgn: 0xEF00 }, match: first }\n", "invalid"),
    ("expect_can numeric network",
     S + "  - within_ms: 50\n    expect_can: { network: 7, j1939: { pgn: 0xEF00 }, match: first }\n", "invalid"),
    ("expect_can missing match",
     S + "  - within_ms: 50\n    expect_can: { network: J1939_CAN, j1939: { pgn: 0xEF00 } }\n", "invalid"),
    ("expect_can invalid match",
     S + "  - within_ms: 50\n    expect_can: { network: J1939_CAN, j1939: { pgn: 0xEF00 }, match: all }\n", "invalid"),
    ("expect_can missing both j1939 and raw",
     S + "  - within_ms: 50\n    expect_can: { network: J1939_CAN, match: first }\n", "invalid"),
    ("expect_can with both j1939 and raw",
     S + "  - within_ms: 50\n    expect_can: { network: J1939_CAN, j1939: { pgn: 0xEF00 }, raw: { id: 0x123 }, match: first }\n", "invalid"),
    ("expect_can j1939 missing both message and pgn",
     S + "  - within_ms: 50\n    expect_can: { network: J1939_CAN, j1939: { sa: 0x10 }, match: first }\n", "invalid"),
    ("expect_can j1939 pgn out of range",
     S + "  - within_ms: 50\n    expect_can: { network: J1939_CAN, j1939: { pgn: 0x40000 }, match: first }\n", "invalid"),
    ("expect_can j1939 sa out of range",
     S + "  - within_ms: 50\n    expect_can: { network: J1939_CAN, j1939: { pgn: 0xEF00, sa: 256 }, match: first }\n", "invalid"),
    ("expect_can j1939 da out of range",
     S + "  - within_ms: 50\n    expect_can: { network: J1939_CAN, j1939: { pgn: 0xEF00, da: -1 }, match: first }\n", "invalid"),
    ("expect_can raw missing both message and id",
     S + "  - within_ms: 50\n    expect_can: { network: J1939_CAN, raw: { extended: false }, match: first }\n", "invalid"),
    ("expect_can raw id out of range",
     S + "  - within_ms: 50\n    expect_can: { network: J1939_CAN, raw: { id: 0x20000000 }, match: first }\n", "invalid"),
    ("expect_can raw extended id with extended false",
     S + "  - within_ms: 50\n    expect_can: { network: J1939_CAN, raw: { id: 0x800, extended: false }, match: first }\n", "invalid"),
    ("expect_can raw quoted extended boolean",
     S + "  - within_ms: 50\n    expect_can: { network: J1939_CAN, raw: { id: 0x123, extended: \"false\" }, match: first }\n", "invalid"),
    ("expect_can expect without codec message name",
     S + "  - within_ms: 50\n    expect_can: { network: J1939_CAN, j1939: { pgn: 0xEF00 }, match: first, expect: { Speed: 100 } }\n", "invalid"),
    ("expect_can expect empty mapping",
     "vehicle_sil_scenario: 2\ncodecs: [{ network: J1939_CAN, file: codecs/test.yaml }]\nsteps:\n"
     "  - within_ms: 50\n    expect_can: { network: J1939_CAN, j1939: { message: SpeedResp }, match: first, expect: {} }\n", "invalid"),
    ("expect_can signal boolean shorthand",
     "vehicle_sil_scenario: 2\ncodecs: [{ network: J1939_CAN, file: codecs/test.yaml }]\nsteps:\n"
     "  - within_ms: 50\n    expect_can: { network: J1939_CAN, j1939: { message: SpeedResp }, match: first, expect: { Speed: true } }\n", "invalid"),
    ("expect_can signal empty mapping",
     "vehicle_sil_scenario: 2\ncodecs: [{ network: J1939_CAN, file: codecs/test.yaml }]\nsteps:\n"
     "  - within_ms: 50\n    expect_can: { network: J1939_CAN, j1939: { message: SpeedResp }, match: first, expect: { Speed: {} } }\n", "invalid"),
    ("expect_can signal invalid state",
     "vehicle_sil_scenario: 2\ncodecs: [{ network: J1939_CAN, file: codecs/test.yaml }]\nsteps:\n"
     "  - within_ms: 50\n    expect_can: { network: J1939_CAN, j1939: { message: SpeedResp }, match: first, expect: { Speed: { state: bogus } } }\n", "invalid"),
    ("expect_can signal state mixed with comparison",
     "vehicle_sil_scenario: 2\ncodecs: [{ network: J1939_CAN, file: codecs/test.yaml }]\nsteps:\n"
     "  - within_ms: 50\n    expect_can: { network: J1939_CAN, j1939: { message: SpeedResp }, match: first, expect: { Speed: { state: valid, ge: 0 } } }\n", "invalid"),
    ("expect_can signal state mixed with special",
     "vehicle_sil_scenario: 2\ncodecs: [{ network: J1939_CAN, file: codecs/test.yaml }]\nsteps:\n"
     "  - within_ms: 50\n    expect_can: { network: J1939_CAN, j1939: { message: SpeedResp }, match: first, expect: { Speed: { state: special, special: parameter_specific } } }\n", "invalid"),
    ("expect_can signal special mixed with comparison",
     "vehicle_sil_scenario: 2\ncodecs: [{ network: J1939_CAN, file: codecs/test.yaml }]\nsteps:\n"
     "  - within_ms: 50\n    expect_can: { network: J1939_CAN, j1939: { message: SpeedResp }, match: first, expect: { Speed: { special: parameter_specific, eq: 0 } } }\n", "invalid"),
    ("expect_can signal near without tolerance",
     "vehicle_sil_scenario: 2\ncodecs: [{ network: J1939_CAN, file: codecs/test.yaml }]\nsteps:\n"
     "  - within_ms: 50\n    expect_can: { network: J1939_CAN, j1939: { message: SpeedResp }, match: first, expect: { Speed: { near: 1000 } } }\n", "invalid"),
    ("expect_can signal tolerance without near",
     "vehicle_sil_scenario: 2\ncodecs: [{ network: J1939_CAN, file: codecs/test.yaml }]\nsteps:\n"
     "  - within_ms: 50\n    expect_can: { network: J1939_CAN, j1939: { message: SpeedResp }, match: first, expect: { Speed: { tolerance: 5 } } }\n", "invalid"),
    ("expect_can signal negative tolerance",
     "vehicle_sil_scenario: 2\ncodecs: [{ network: J1939_CAN, file: codecs/test.yaml }]\nsteps:\n"
     "  - within_ms: 50\n    expect_can: { network: J1939_CAN, j1939: { message: SpeedResp }, match: first, expect: { Speed: { near: 1000, tolerance: -1 } } }\n", "invalid"),
    ("expect_can signal ordering with non-numeric enum",
     "vehicle_sil_scenario: 2\ncodecs: [{ network: J1939_CAN, file: codecs/test.yaml }]\nsteps:\n"
     "  - within_ms: 50\n    expect_can: { network: J1939_CAN, j1939: { message: SpeedResp }, match: first, expect: { Mode: { ge: On } } }\n", "invalid"),
    ("expect_can j1939 da on PDU2 PGN",
     S + "  - within_ms: 50\n    expect_can: { network: J1939_CAN, j1939: { pgn: 0xFF10, da: 0x20 }, match: first }\n", "check only"),
    ("expect_can j1939 PDU1 PGN with nonzero low byte",
     S + "  - within_ms: 50\n    expect_can: { network: J1939_CAN, j1939: { pgn: 0xEF01 }, match: first }\n", "check only"),
    ("expect_can unknown network",
     S + "  - within_ms: 50\n    expect_can: { network: MissingCAN, j1939: { pgn: 0xEF00 }, match: first }\n", "check only"),
    ("availability pure, compound, and parameterized on absent variable",
     "vehicle_sil_scenario: 2\nparams: { expected_avail: active }\nsteps:\n" + SET +
     "  - expect: { Engine.engine.turbo: { availability: active } }\n"
     "  - expect: { Engine.engine.turbo: { availability: inactive, near: 0.8, tolerance: 0.05 } }\n"
     "  - expect: { Engine.engine.turbo: { availability: unknown, ge: 0, le: 1 } }\n"
     "  - wait_until: { Engine.engine.turbo: { availability: \"${expected_avail}\" } }\n    timeout_ms: 100\n"
     "  - expect: { Engine.engine.turbo: { eq: { variable: Engine.engine.speed }, availability: active } }\n",
     "valid"),
    ("availability on non-reporting variable",
     S + "  - expect: { Engine.engine.speed: { availability: active } }\n", "check only"),
    ("availability on built-in variable",
     S + "  - expect: { Engine.ecu.connected: { availability: active } }\n", "check only"),
    ("availability parameter expanding to invalid word",
     "vehicle_sil_scenario: 2\nparams: { expected_avail: ready }\nsteps:\n" + SET +
     "  - expect: { Engine.engine.speed: { availability: \"${expected_avail}\" } }\n", "check only"),
    ("availability with invalid word",
     S + "  - expect: { Engine.engine.speed: { availability: ready } }\n", "invalid"),
    ("availability with YAML 1.1 boolean word",
     S + "  - expect: { Engine.engine.speed: { availability: on } }\n", "invalid"),
    ("availability with boolean",
     S + "  - expect: { Engine.engine.speed: { availability: true } }\n", "invalid"),
    ("availability with number",
     S + "  - expect: { Engine.engine.speed: { availability: 1 } }\n", "invalid"),
    ("availability mixed with direct variable shorthand",
     S + "  - expect: { Dashboard.dashboard.engine_speed: { variable: Engine.engine.speed, availability: active } }\n", "invalid"),
    ("availability with near without tolerance",
     S + "  - expect: { Engine.engine.speed: { availability: active, near: 5 } }\n", "invalid"),
    ("availability with tolerance without near",
     S + "  - expect: { Engine.engine.speed: { availability: active, tolerance: 1 } }\n", "invalid"),
    ("transition rising, falling, changed, and parameterized",
     "vehicle_sil_scenario: 2\nparams:\n  edge: rising\nsteps:\n"
     "  - at_ms: 10\n    expect: { Dashboard.dashboard.engine_lost: { transition: \"${edge}\" } }\n"
     "  - expect: { Dashboard.dashboard.engine_lost: { transition: falling } }\n    within_ms: 100\n"
     "  - wait_until: { Dashboard.dashboard.engine_speed: { transition: changed } }\n    timeout_ms: 100\n",
     "valid"),
    ("transition rising on non-bool variable",
     S + "  - expect: { Engine.engine.speed: { transition: rising } }\n", "check only"),
    ("transition on built-in variable",
     S + "  - expect: { Engine.ecu.connected: { transition: rising } }\n", "check only"),
    ("transition under samples as_sent",
     "vehicle_sil_scenario: 2\nsamples: as_sent\nsteps:\n"
     "  - expect: { Dashboard.dashboard.engine_lost: { transition: rising } }\n", "check only"),
    ("transition with hold_for_ms",
     S + "  - expect: { Dashboard.dashboard.engine_lost: { transition: rising } }\n    hold_for_ms: 50\n",
     "check only"),
    ("transition with unsupported word unchanged",
     S + "  - expect: { Dashboard.dashboard.engine_speed: { transition: unchanged } }\n", "invalid"),
    ("transition with invalid word",
     S + "  - expect: { Dashboard.dashboard.engine_lost: { transition: edge } }\n", "invalid"),
    ("transition with boolean value",
     S + "  - expect: { Dashboard.dashboard.engine_lost: { transition: true } }\n", "invalid"),
    ("transition mixed with value comparison",
     S + "  - expect: { Dashboard.dashboard.engine_lost: { transition: rising, eq: true } }\n", "invalid"),
    ("transition mixed with availability",
     S + "  - expect: { Dashboard.dashboard.engine_lost: { transition: rising, availability: active } }\n", "invalid"),
    ("transition mixed with variable shorthand",
     S + "  - expect: { Dashboard.dashboard.engine_lost: { variable: Engine.ecu.connected, transition: rising } }\n",
     "invalid"),
    ("parallel step with set, ramp, wave, after_steps, and template",
     "vehicle_sil_scenario: 2\nparams: { hold: 20, label: 'b1' }\nsteps:\n"
     "  - name: combined parallel\n"
     "    at_ms: 0\n"
     "    parallel:\n"
     "      branches:\n"
     "        - steps:\n"
     "            - name: \"${label}\"\n"
     "              ramp: { Engine.engine.throttle: { from: 0, to: 80, over_ms: 200 } }\n"
     "            - after_steps: 1\n"
     "              wave: { Engine.engine.throttle: { pulse: { value: 50, width_ms: \"${hold}\" } } }\n"
     "              undersampled: ok\n"
     "        - steps:\n"
     "            - after_ms: 50\n"
     "              set: { Engine.ecu.connected: true }\n"
     "            - after_ms: 250\n"
     "              template: templates/noop.yaml\n"
     "              params: { ms: 10, label: ok }\n"
     "  - after_ms: 10\n"
     "    set: { Engine.engine.throttle: 0 }\n", "valid"),
    ("parallel single branch",
     S + "  - after_ms: 10\n    parallel:\n      branches:\n        - steps:\n            - set: { Engine.engine.throttle: 10 }\n",
     "valid"),
    ("parallel empty branches",
     S + "  - parallel: { branches: [] }\n", "invalid"),
    ("parallel missing branches",
     S + "  - parallel: {}\n", "invalid"),
    ("parallel unknown key",
     S + "  - parallel: { branches: [{ steps: [{ set: { Engine.engine.throttle: 10 } }] }], mode: fast }\n", "invalid"),
    ("parallel branch empty steps",
     S + "  - parallel: { branches: [{ steps: [] }] }\n", "invalid"),
    ("parallel branch missing steps",
     S + "  - parallel: { branches: [{}] }\n", "invalid"),
    ("parallel branch unknown key",
     S + "  - parallel: { branches: [{ steps: [{ set: { Engine.engine.throttle: 10 } }], name: b1 }] }\n", "invalid"),
    ("parallel with after_steps on parent",
     S + "  - after_steps: 1\n    parallel: { branches: [{ steps: [{ set: { Engine.engine.throttle: 10 } }] }] }\n", "invalid"),
    ("parallel nested inside branch",
     S + "  - parallel:\n      branches:\n        - steps:\n            - parallel: { branches: [{ steps: [{ set: { Engine.engine.throttle: 10 } }] }] }\n",
     "invalid"),
    ("parallel branch with at_ms",
     S + "  - parallel: { branches: [{ steps: [{ at_ms: 10, set: { Engine.engine.throttle: 10 } }] }] }\n", "invalid"),
    ("parallel branch with expect",
     S + "  - parallel: { branches: [{ steps: [{ expect: { Engine.engine.speed: { ge: 0 } } }] }] }\n", "invalid"),
    ("parallel branch with wait_until",
     S + "  - parallel: { branches: [{ steps: [{ wait_until: { Engine.engine.speed: { ge: 0 } }, timeout_ms: 10 }] }] }\n", "invalid"),
    ("parallel branch with dither",
     S + "  - parallel: { branches: [{ steps: [{ dither: { Engine.engine.throttle: none } }] }] }\n", "invalid"),
    ("parallel branch with expect_can",
     S + "  - parallel: { branches: [{ steps: [{ within_ms: 10, expect_can: { network: J1939_CAN, j1939: { pgn: 0xEF00 }, match: first } }] }] }\n", "invalid"),
    ("parallel branch ramp with beside expect",
     S + "  - parallel: { branches: [{ steps: [{ ramp: { Engine.engine.throttle: { to: 50, over_ms: 10 } }, expect: { Engine.engine.speed: { ge: 0 } } }] }] }\n", "invalid"),
    ("parallel branch wave with beside expect",
     S + "  - parallel: { branches: [{ steps: [{ wave: { Engine.engine.throttle: { pulse: { value: 50, width_ms: 10 } } }, expect: { Engine.engine.speed: { ge: 0 } } }] }] }\n", "invalid"),
    ("parallel branch template with after_steps",
     S + "  - parallel: { branches: [{ steps: [{ after_steps: 1, template: templates/noop.yaml }] }] }\n", "invalid"),
    ("parallel branch step with after_ms and after_steps",
     S + "  - parallel: { branches: [{ steps: [{ after_ms: 10, after_steps: 1, set: { Engine.engine.throttle: 10 } }] }] }\n", "invalid"),
    ("repeat basic",
     S + "  - repeat: 2\n    steps:\n      - set: { Engine.engine.throttle: 50 }\n      - after_ms: 50\n        set: { Engine.engine.throttle: 0 }\n", "valid"),
    ("repeat with at_ms on outer and parameter count",
     "vehicle_sil_scenario: 2\nparams: { n: 2 }\nsteps:\n  - name: pulse\n    at_ms: 10\n    repeat: \"${n}\"\n    steps:\n      - set: { Engine.engine.throttle: 20 }\n      - after_ms: 10\n        expect: { Engine.engine.speed: { ge: 0 } }\n", "valid"),
    ("repeat inside parallel branch",
     S + "  - parallel: { branches: [{ steps: [{ repeat: 2, steps: [{ set: { Engine.engine.throttle: 10 } }, { after_ms: 10, set: { Engine.engine.throttle: 20 } }] }] }] }\n", "valid"),
    ("repeat zero",
     S + "  - repeat: 0\n    steps:\n      - set: { Engine.engine.throttle: 10 }\n", "invalid"),
    ("repeat negative",
     S + "  - repeat: -1\n    steps:\n      - set: { Engine.engine.throttle: 10 }\n", "invalid"),
    ("repeat float",
     S + "  - repeat: 1.5\n    steps:\n      - set: { Engine.engine.throttle: 10 }\n", "invalid"),
    ("repeat bool",
     S + "  - repeat: true\n    steps:\n      - set: { Engine.engine.throttle: 10 }\n", "invalid"),
    ("repeat quoted string",
     S + "  - repeat: \"2\"\n    steps:\n      - set: { Engine.engine.throttle: 10 }\n", "invalid"),
    ("repeat exceeds budget",
     S + "  - repeat: 10001\n    steps:\n      - set: { Engine.engine.throttle: 10 }\n", "invalid"),
    ("repeat missing steps",
     S + "  - repeat: 2\n", "invalid"),
    ("repeat empty steps",
     S + "  - repeat: 2\n    steps: []\n", "invalid"),
    ("repeat with at_ms inside body",
     S + "  - repeat: 2\n    steps:\n      - at_ms: 10\n        set: { Engine.engine.throttle: 10 }\n", "invalid"),
    ("repeat with after_steps on outer",
     S + "  - after_steps: 1\n    repeat: 2\n    steps:\n      - set: { Engine.engine.throttle: 10 }\n", "invalid"),
    ("steps without repeat",
     S + "  - set: { Engine.engine.throttle: 10 }\n    steps:\n      - set: { Engine.engine.throttle: 20 }\n", "invalid"),
    ("repeat inside parallel branch with expect",
     S + "  - parallel: { branches: [{ steps: [{ repeat: 2, steps: [{ expect: { Engine.engine.speed: { ge: 0 } } }] }] }] }\n", "invalid"),
    ("conditional set at positive time",
     S + "  - at_ms: 20\n    if: { Engine.engine.speed: { ge: 1700 } }\n    set: { Engine.engine.throttle: 20 }\n", "valid"),
    ("conditional set inside parallel branch",
     S + "  - at_ms: 20\n    parallel: { branches: [{ steps: [{ if: { Engine.engine.speed: { ge: 1700 } }, set: { Engine.engine.throttle: 20 } }] }] }\n", "valid"),
    ("conditional set at time 0",
     S + "  - at_ms: 0\n    if: { Engine.engine.speed: { ge: 1700 } }\n    set: { Engine.engine.throttle: 20 }\n", "check only"),
    ("if on template call step rejected",
     S + "  - at_ms: 20\n    if: { Engine.engine.speed: { ge: 1700 } }\n    template: templates/noop.yaml\n", "invalid"),
    ("if on repeat step rejected",
     S + "  - at_ms: 20\n    if: { Engine.engine.speed: { ge: 1700 } }\n    repeat: 2\n    steps:\n      - set: { Engine.engine.throttle: 20 }\n", "invalid"),
    ("if on parallel step rejected",
     S + "  - at_ms: 20\n    if: { Engine.engine.speed: { ge: 1700 } }\n    parallel: { branches: [{ steps: [{ set: { Engine.engine.throttle: 20 } }] }] }\n", "invalid"),
    ("if on ramp step rejected",
     S + "  - at_ms: 20\n    if: { Engine.engine.speed: { ge: 1700 } }\n    ramp: { Engine.engine.throttle: { to: 20, over_ms: 10 } }\n", "invalid"),
    ("if on wave step rejected",
     S + "  - at_ms: 20\n    if: { Engine.engine.speed: { ge: 1700 } }\n    wave: { Engine.engine.throttle: { pulse: { value: 20, width_ms: 10 } } }\n", "invalid"),
    ("if on expect step rejected",
     S + "  - at_ms: 20\n    if: { Engine.engine.speed: { ge: 1700 } }\n    expect: { Engine.engine.speed: { ge: 0 } }\n", "invalid"),
    ("if on wait_until step rejected",
     S + "  - at_ms: 20\n    if: { Engine.engine.speed: { ge: 1700 } }\n    wait_until: { Engine.engine.speed: { ge: 0 } }\n    timeout_ms: 50\n", "invalid"),
    ("if on dither step rejected",
     S + "  - at_ms: 20\n    if: { Engine.engine.speed: { ge: 1700 } }\n    dither: { Engine.engine.throttle: none }\n", "invalid"),
    ("if on expect_can step rejected",
     S + "  - at_ms: 20\n    if: { Engine.engine.speed: { ge: 1700 } }\n    within_ms: 50\n    expect_can: { network: J1939_CAN, j1939: { pgn: 0xEF00 }, match: first }\n", "invalid"),
    ("if on start step rejected",
     S + "  - at_ms: 20\n    if: { Engine.engine.speed: { ge: 1700 } }\n    start: Engine\n", "invalid"),
    ("if on stop step rejected",
     S + "  - at_ms: 20\n    if: { Engine.engine.speed: { ge: 1700 } }\n    stop: Engine\n", "invalid"),
    ("if alone without action rejected",
     S + "  - at_ms: 20\n    if: { Engine.engine.speed: { ge: 1700 } }\n", "invalid"),
    ("if with any rejected",
     S + "  - at_ms: 20\n    if:\n      any:\n        - Engine.engine.speed: { ge: 1700 }\n    set: { Engine.engine.throttle: 20 }\n", "invalid"),
    ("single-layer any in expect and wait_until",
     "vehicle_sil_scenario: 2\nparams: { low: 10, high: 20, tol: 0.5 }\nsteps:\n" + SET +
     "  - expect:\n      any:\n        - Engine.engine.speed: { lt: \"${low}\" }\n        - Engine.engine.speed: { gt: \"${high}\" }\n"
     "  - wait_until:\n      any:\n        - Engine.engine.speed: { near: 1800, tolerance: \"${tol}\" }\n        - Dashboard.dashboard.engine_lost: false\n    timeout_ms: 200\n",
     "valid"),
    ("any with samples as_sent",
     "vehicle_sil_scenario: 2\nsamples: as_sent\nsteps:\n  - expect:\n      any:\n        - Engine.engine.speed: { lt: 10 }\n",
     "check only"),
    ("any mixed with sibling key",
     S + "  - expect:\n      any:\n        - Engine.engine.speed: { lt: 10 }\n      Engine.engine.speed: { gt: 20 }\n",
     "invalid"),
    ("any empty list",
     S + "  - expect: { any: [] }\n", "invalid"),
    ("any non-sequence mapping",
     S + "  - expect: { any: { Engine.engine.speed: 10 } }\n", "invalid"),
    ("any nested any",
     S + "  - expect:\n      any:\n        - any:\n            - Engine.engine.speed: { lt: 10 }\n",
     "invalid"),
    ("any multi-key item",
     S + "  - expect:\n      any:\n        - { Engine.engine.speed: { lt: 10 }, Dashboard.dashboard.engine_speed: { gt: 20 } }\n",
     "invalid"),
    ("any multiple comparison operators in one item",
     S + "  - expect:\n      any:\n        - Engine.engine.speed: { ge: 10, le: 20 }\n",
     "invalid"),
    ("any with availability",
     S + "  - expect:\n      any:\n        - Engine.engine.speed: { availability: active }\n",
     "invalid"),
    ("any with transition literal",
     S + "  - expect:\n      any:\n        - Dashboard.dashboard.engine_lost: { transition: rising }\n",
     "invalid"),
    ("any with transition param",
     "vehicle_sil_scenario: 2\nparams: { tr: changed }\nsteps:\n  - expect:\n      any:\n        - Engine.engine.speed: { transition: \"${tr}\" }\n",
     "invalid"),
    ("any mixed with sibling transition",
     S + "  - expect:\n      any:\n        - Engine.engine.speed: { lt: 10 }\n      Dashboard.dashboard.engine_lost: { transition: rising }\n",
     "invalid"),
    ("any with transition inside repeat",
     S + "  - repeat: 2\n    steps:\n      - expect:\n          any:\n            - Dashboard.dashboard.engine_lost: { transition: rising }\n",
     "invalid"),
    ("transition and any in separate steps",
     S + "  - wait_until: { Dashboard.dashboard.engine_lost: { transition: rising } }\n    timeout_ms: 200\n"
     "  - expect:\n      any:\n        - Engine.engine.speed: { lt: 10 }\n        - Engine.engine.speed: { gt: 20 }\n",
     "valid"),
    ("any with variable reference",
     S + "  - expect:\n      any:\n        - Dashboard.dashboard.engine_speed: { variable: Engine.engine.speed }\n",
     "invalid"),
    ("any on expect beside ramp",
     S + "  - ramp: { Engine.engine.throttle: { from: 0, to: 10, over_ms: 20 } }\n    expect:\n      any:\n        - Engine.engine.speed: { ge: 0 }\n",
     "invalid"),
    ("any on expect beside wave",
     S + "  - wave: { Engine.engine.throttle: { pulse: { value: 5, width_ms: 20 } } }\n    expect:\n      any:\n        - Engine.engine.speed: { ge: 0 }\n",
     "invalid"),
]

T = "vehicle_sil_scenario_template: 2\n"
TEMPLATE_SAMPLES = [
    ("the least", T + "steps:\n" + SET, "valid"),
    ("JSON", '{"vehicle_sil_scenario_template": 2, "steps": [{"set": {"Engine.engine.throttle": 5}}]}', "valid"),
    ("parameters and relative .. inside templates",
     T + "name: reusable\nparameters:\n  ms:\n    type: integer\n    default: 10\n    values: [10, 20]\n"
     "    description: delay\n  label:\n    type: string\n    default: ok\nsteps:\n"
     "  - name: \"${label}\"\n    after_ms: ${ms}\n    template: ../templates/noop.yaml\n"
     "  - wave: { Engine.engine.throttle: { points: { file: ../points.csv, value: throttle } } }\n", "valid"),
    ("no format version", "steps:\n" + SET, "invalid"),
    ("template any with transition rejected",
     T + "parameters: { tr: { type: string, default: rising } }\nsteps:\n"
     "  - expect:\n      any:\n        - Dashboard.dashboard.engine_lost: { transition: \"${tr}\" }\n",
     "invalid"),
    ("wrong format version", "vehicle_sil_scenario_template: 1\nsteps:\n" + SET, "invalid"),
    ("future template version", "vehicle_sil_scenario_template: 3\nsteps:\n" + SET, "invalid"),
    ("unknown top key", T + "only: [small]\nsteps:\n" + SET, "invalid"),
    ("empty steps", T + "steps: []\n", "invalid"),
    ("empty parameter definition", T + "parameters:\n  x: {}\nsteps:\n" + SET, "invalid"),
    ("null parameter definition", T + "parameters:\n  x:\nsteps:\n" + SET, "invalid"),
    ("parameter without type", T + "parameters:\n  x:\n    default: 1\nsteps:\n" + SET, "invalid"),
    ("parameter default type mismatch", T + "parameters:\n  x:\n    type: integer\n    default: 1.5\nsteps:\n" + SET, "invalid"),
    ("parameter string with unquoted int default", T + "parameters:\n  x:\n    type: string\n    default: 1\nsteps:\n" + SET, "invalid"),
    ("parameter values empty", T + "parameters:\n  x:\n    type: integer\n    values: []\nsteps:\n" + SET, "invalid"),
    ("parameter description with quoted number",
     T + 'parameters:\n  x:\n    type: integer\n    description: "123"\nsteps:\n' + SET, "valid"),
    ("parameter description with unquoted text",
     T + "parameters:\n  x:\n    type: integer\n    description: hello world\nsteps:\n" + SET, "valid"),
    ("parameter description with unquoted number",
     T + "parameters:\n  x:\n    type: integer\n    description: 123\nsteps:\n" + SET, "invalid"),
    ("parameter description with unquoted boolean",
     T + "parameters:\n  x:\n    type: integer\n    description: true\nsteps:\n" + SET, "invalid"),
    ("root-escaping .. in template path",
     T + "steps:\n  - template: ../../escape.yaml\n", "check only"),
    ("root-escaping .. in points file inside template",
     T + "steps:\n  - wave: { Engine.engine.throttle: { points: { file: ../../points.csv, value: throttle } } }\n",
     "check only"),
    ("points file with double slash inside template",
     T + "steps:\n  - wave: { Engine.engine.throttle: { points: { file: traces//points.csv, value: throttle } } }\n",
     "invalid"),
    ("points file with trailing slash inside template",
     T + "steps:\n  - wave: { Engine.engine.throttle: { points: { file: traces/, value: throttle } } }\n",
     "invalid"),
    ("YAML 1.2 leading dot float in template",
     T + "parameters:\n  x: { type: number, default: .5 }\nsteps:\n  - set: { Engine.engine.throttle: \"${x}\" }\n",
     "valid"),
    ("YAML 1.2 plus float in template",
     T + "parameters:\n  x: { type: number, default: +1.5 }\nsteps:\n  - set: { Engine.engine.throttle: \"${x}\" }\n",
     "valid"),
    ("YAML 1.2 plus int in template",
     T + "parameters:\n  x: { type: integer, default: +5 }\nsteps:\n  - set: { Engine.engine.throttle: \"${x}\" }\n",
     "valid"),
    ("YAML 1.2 octal int in template",
     T + "parameters:\n  x: { type: integer, default: 0o7 }\nsteps:\n  - set: { Engine.engine.throttle: \"${x}\" }\n",
     "check only"),
    ("repeat in template",
     T + "parameters:\n  n: { type: integer, default: 2 }\nsteps:\n  - repeat: \"${n}\"\n    steps:\n      - set: { Engine.engine.throttle: 10 }\n      - after_ms: 10\n        set: { Engine.engine.throttle: 0 }\n",
     "valid"),
    ("repeat with at_ms in template",
     T + "steps:\n  - repeat: 2\n    steps:\n      - at_ms: 10\n        set: { Engine.engine.throttle: 10 }\n",
     "invalid"),
    ("conditional set in template",
     T + "steps:\n  - after_ms: 20\n    if: { Engine.engine.speed: { ge: 1700 } }\n    set: { Engine.engine.throttle: 20 }\n",
     "valid"),
    ("if on template call inside template rejected",
     T + "steps:\n  - after_ms: 20\n    if: { Engine.engine.speed: { ge: 1700 } }\n    template: ../templates/noop.yaml\n",
     "invalid"),
    ("variable comparison in template",
     T + "parameters:\n  tol: { type: number, default: 10 }\nsteps:\n"
     "  - expect: { Dashboard.dashboard.engine_speed: { near: { variable: Engine.engine.speed }, tolerance: \"${tol}\" } }\n",
     "valid"),
    ("parameter in variable reference inside template",
     T + "parameters:\n  rhs: { type: string, default: Engine.engine.speed }\nsteps:\n"
     "  - expect: { Dashboard.dashboard.engine_speed: { variable: \"${rhs}\" } }\n",
     "invalid"),
    ("expect_can step inside template",
     T + "parameters:\n  win: { type: integer, default: 50 }\nsteps:\n"
     "  - within_ms: \"${win}\"\n    expect_can: { network: J1939_CAN, j1939: { pgn: 0xEF00, sa: 0x10 }, match: any }\n",
     "valid"),
    ("top-level codecs not allowed in template",
     T + "codecs: [{ network: J1939_CAN, file: codecs/test.yaml }]\nsteps:\n" + SET, "invalid"),
    ("availability condition in template",
     T + "parameters:\n  avail: { type: string, default: active }\nsteps:\n" + SET +
     "  - expect: { Engine.engine.turbo: { availability: \"${avail}\", near: 0.5, tolerance: 0.1 } }\n", "valid"),
    ("availability with invalid word in template",
     T + "steps:\n  - expect: { Engine.engine.speed: { availability: bogus } }\n", "invalid"),
    ("transition condition in template",
     T + "parameters:\n  edge: { type: string, default: rising }\nsteps:\n"
     "  - expect: { Dashboard.dashboard.engine_lost: { transition: \"${edge}\" } }\n", "valid"),
    ("transition with invalid word in template",
     T + "steps:\n  - expect: { Dashboard.dashboard.engine_lost: { transition: bogus } }\n", "invalid"),
    ("parallel step inside template with relative template path",
     T + "parameters:\n  ms: { type: integer, default: 30 }\nsteps:\n"
     "  - name: tpl parallel\n"
     "    parallel:\n"
     "      branches:\n"
     "        - steps:\n"
     "            - after_ms: \"${ms}\"\n"
     "              set: { Engine.engine.throttle: 25 }\n"
     "        - steps:\n"
     "            - after_ms: 10\n"
     "              template: ../templates/noop.yaml\n", "valid"),
    ("nested parallel inside template branch",
     T + "steps:\n  - parallel: { branches: [{ steps: [{ parallel: { branches: [{ steps: [{ set: { Engine.engine.throttle: 5 } }] }] } }] }] }\n",
     "invalid"),
    ("single-layer any inside template",
     T + "parameters:\n  lo: { type: number, default: 10 }\nsteps:\n"
     "  - expect:\n      any:\n        - Engine.engine.speed: { lt: \"${lo}\" }\n        - Engine.engine.speed: { gt: 2000 }\n",
     "valid"),
]


# --- the launcher ---------------------------------------------------------------------------------------------




# --- tests ----------------------------------------------------------------------------------------------------


class SchemaFiles(unittest.TestCase):
    maxDiff = None

    def test_the_schemas_are_json_schemas(self):
        for schema in (SIMULATION, PEER, SCENARIO, SCENARIO_TEMPLATE, TIMELINE, RUN_REQUEST, CONTROL_METRICS, BENCHMARK_REPORT, PROJECT, CODEC):
            jsonschema.Draft7Validator.check_schema(schema)
            self.assertEqual(schema["$schema"], "http://json-schema.org/draft-07/schema#")
        jsonschema.Draft202012Validator.check_schema(DASHBOARD)
        self.assertEqual(DASHBOARD["$schema"], "https://json-schema.org/draft/2020-12/schema")

        for schema in (
            SIMULATION, PEER, SCENARIO, SCENARIO_TEMPLATE, TIMELINE, RUN_REQUEST,
            CONTROL_METRICS, BENCHMARK_REPORT, PROJECT, CODEC, DASHBOARD,
        ):
            def walk(node, _schema=schema):
                if isinstance(node, dict):
                    if "$ref" in node:
                        resolve(_schema, node)  # KeyError if it leads nowhere
                    for value in node.values():
                        walk(value, _schema)
                elif isinstance(node, list):
                    for value in node:
                        walk(value, _schema)
            walk(schema)

    def test_every_mapping_refuses_unknown_keys_and_describes_its_keys(self):
        for name, schema, mappings in (
            ("simulation", SIMULATION, simulation_mappings()),
            ("peer", PEER, peer_mappings()),
            ("scenario", SCENARIO, scenario_mappings()),
            ("scenario-template", SCENARIO_TEMPLATE, template_mappings()),
            ("project", PROJECT, project_mappings()),
        ):
            for where, mapping in mappings.items():
                if where != "step":
                    self.assertIs(mapping.get("additionalProperties"), False, f"{name}: {where}")
                for key, value in mapping["properties"].items():
                    described = value.get("description") or resolve(schema, value).get("description")
                    self.assertTrue(described, f"{name}.schema.json: {where}: {key} has no description (the text an "
                                               "editor shows for the key)")
        for kind, step in step_kinds().items():
            self.assertIs(step.get("additionalProperties"), False, kind)
            self.assertIn(kind, step["required"], f"step_{kind} must require the key {kind}")
            self.assertLessEqual({"at_ms", "after_ms"}, set(step["properties"]), f"step_{kind} has no time")

    def test_the_template_schema_matches_the_scenario_schema(self):
        self.assertIn("parameter_def", SCENARIO_TEMPLATE["definitions"])
        synced = sync_scenario_template_schema(SCENARIO, SCENARIO_TEMPLATE)
        self.assertEqual(
            SCENARIO_TEMPLATE,
            synced,
            "schema/scenario-template.schema.json is out of sync with schema/scenario.schema.json: "
            "run `python3 tests/schema/test_schemas.py --sync`",
        )
        self.assertEqual(
            list(SCENARIO_TEMPLATE["definitions"].keys()),
            list(SCENARIO["definitions"].keys()) + ["parameter_def"],
            "schema/scenario-template.schema.json definition order drifted: "
            "run `python3 tests/schema/test_schemas.py --sync`",
        )

    def test_sync_schemas_repairs_template_definitions_and_copies(self):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_root = Path(tmp)
            for rel in (
                "schema/scenario.schema.json",
                "schema/scenario-template.schema.json",
            ):
                dst = tmp_root / rel
                dst.parent.mkdir(parents=True, exist_ok=True)
                dst.write_bytes((ROOT / rel).read_bytes())

            # Mutate a shared definition in scenario.schema.json and verify sync propagates it to
            # scenario-template.schema.json only (template/schema/ is staged by scripts/package.py).
            scen_path = tmp_root / "schema" / "scenario.schema.json"
            tpl_path = tmp_root / "schema" / "scenario-template.schema.json"
            updated_scen = json.loads(scen_path.read_text(encoding="utf-8"))
            updated_scen["definitions"]["at_ms"]["description"] = "updated at_ms description"
            scen_path.write_text(json.dumps(updated_scen, indent=2) + "\n", encoding="utf-8", newline="\n")

            updated = sync_schemas(tmp_root)
            self.assertEqual(updated, ["schema/scenario-template.schema.json"])
            synced_tpl = json.loads(tpl_path.read_text(encoding="utf-8"))
            self.assertEqual(synced_tpl["definitions"]["at_ms"]["description"], "updated at_ms description")
            self.assertFalse((tmp_root / "template" / "schema").exists())
            # Second sync is a no-op.
            self.assertEqual(sync_schemas(tmp_root), [])

    def test_the_examples_are_valid(self):
        schemas = {
            "simulation.schema.json": SIMULATION,
            "peer.schema.json": PEER,
            "scenario.schema.json": SCENARIO,
            "scenario-template.schema.json": SCENARIO_TEMPLATE,
            "project.schema.json": PROJECT,
            "dashboard.schema.json": DASHBOARD,
            "codec.schema.json": CODEC,
        }
        seen = {schema: 0 for schema in KINDS.values()}
        for path in yaml_files():
            data = load(path.read_text(encoding="utf-8"))
            kind = kind_of(data)
            if kind is None:
                continue
            seen[kind] += 1
            schema = schemas[kind]
            self.assertEqual(problems(schema, data), [],
                             f"{path.relative_to(ROOT)} is not valid for {kind}: if the reader accepts the "
                             "file, the schema is too strict; correct the schema")
        self.assertGreater(seen["simulation.schema.json"], 3)
        self.assertGreater(seen["scenario.schema.json"], 3)
        self.assertGreater(seen["scenario-template.schema.json"], 0)
        self.assertGreater(seen["project.schema.json"], 0)
        self.assertGreaterEqual(seen["dashboard.schema.json"], 2)
        self.assertGreaterEqual(seen["codec.schema.json"], 5)

    def test_the_yaml_of_the_documents_is_valid(self):
        seen = {"simulation": 0, "peer": 0, "scenario": 0, "scenario-template": 0, "project": 0, "dashboard": 0}
        found = set()
        for path in documents():
            name = path.relative_to(ROOT).as_posix()
            for line, before, text in yaml_blocks(path):
                try:
                    data = load(text)
                except YamlContractError:
                    continue  # a sketch with "..." or intentionally invalid YAML syntax
                if not isinstance(data, dict):
                    continue
                whole = kind_of(data)
                if whole == "simulation.schema.json" or (whole is None and set(data) <= keys_of(SIMULATION)
                                                          and {"participants", "networks", "variants"} & set(data)):
                    kind, schema = "simulation", SIMULATION
                elif whole == "peer.schema.json":
                    kind, schema = "peer", PEER
                elif whole == "scenario-template.schema.json" or (
                    whole is None and set(data) <= keys_of(SCENARIO_TEMPLATE) and "parameters" in data and "steps" in data
                ):
                    kind, schema = "scenario-template", SCENARIO_TEMPLATE
                elif whole == "scenario.schema.json" or (whole is None and set(data) <= keys_of(SCENARIO)
                                                         and "steps" in data):
                    kind, schema = "scenario", SCENARIO
                elif whole == "project.schema.json":
                    kind, schema = "project", PROJECT
                elif whole == "dashboard.schema.json":
                    kind, schema = "dashboard", DASHBOARD
                else:
                    continue
                seen[kind] += 1
                said = problems(schema if whole else without_required(schema), data)
                key = f"{english_name(path)}:{before}"
                expected = MISTAKES_IN_DOCUMENTS.get(key)
                if expected is None:
                    self.assertEqual(said, [], f"{name}:{line}: the YAML block is not valid for schema/{kind}.schema."
                                               "json: correct the block, or the schema if the launcher reads it")
                else:
                    found.add(key)
                    for start in expected:
                        self.assertTrue(any(s.startswith(start) for s in said),
                                        f"{name}:{line}: the schema should find the mistake at {start!r}; it says {said}")
        self.assertGreater(seen["simulation"], 3)
        self.assertGreaterEqual(seen["peer"], 2)
        self.assertGreater(seen["scenario"], 3)
        self.assertGreater(seen["scenario-template"], 0)
        self.assertGreaterEqual(seen["project"], 2)
        self.assertGreaterEqual(seen["dashboard"], 2)
        self.assertEqual(found, set(MISTAKES_IN_DOCUMENTS), "a block of MISTAKES_IN_DOCUMENTS is not in the documents "
                                                             "any more: correct the list")

    def test_the_samples_are_valid_or_not_as_they_say(self):
        for schema, samples in ((SIMULATION, CONFIG_SAMPLES), (PEER, PEER_SAMPLES), (SCENARIO, SCENARIO_SAMPLES),
                                (SCENARIO_TEMPLATE, TEMPLATE_SAMPLES)):
            for what, text, verdict in samples:
                try:
                    data = load(text)
                except YamlContractError as err:
                    self.assertNotEqual(verdict, "valid", f"{what}: valid sample failed YAML contract: {err}\n{text}")
                    continue
                said = problems(schema, data)
                if verdict == "invalid":
                    self.assertNotEqual(said, [], f"{what}: the schema should refuse\n{text}")
                else:
                    self.assertEqual(said, [], f"{what}: the schema should accept\n{text}")

    def test_every_key_is_in_its_document(self):
        def code_spans(path: Path) -> set[str]:
            return set(re.findall(r"`([^`\n]+)`", path.read_text(encoding="utf-8")))

        config_pages, scenario_pages = pages("simulation-config.md"), pages("scenario.md")
        self.assertTrue(config_pages and scenario_pages, "docs/simulation-config.md and docs/scenario.md are missing")
        mappings = simulation_mappings()
        for path in config_pages:
            doc = path.relative_to(ROOT).as_posix()
            spans = code_spans(path)
            words = {word for span in spans for word in re.findall(r"[A-Za-z0-9_]+", span)}
            for key in keys_of(mappings["top"]):
                self.assertIn(key, spans, f"{doc} has no `{key}` (the table of the keys)")
            for key in keys_of(mappings["network"]):
                self.assertIn(f"networks[].{key}", spans, f"{doc}: the table of the keys")
            for key in keys_of(mappings["participant"]):
                self.assertIn(f"participants[].{key}", spans, f"{doc}: the table of the keys")
            for key in keys_of(mappings["variant participant"]):
                self.assertIn(f"…<participant>.{key}", spans, f"{doc}: the table of the variants")
            for key in keys_of(mappings["variant"]):
                self.assertTrue(any(s.startswith("variants.<") and s.endswith(f".{key}") or
                                    s.startswith("variants.<") and f".{key}." in s for s in spans),
                                f"{doc} has no `variants.<variant>.{key}` (the table of the variants)")
            for key in keys_of(mappings["variable"]):
                self.assertIn(key, words, f"{doc} does not name the key {key} of a variable mapping")
            for key in keys_of(mappings["j1939 node"]):
                self.assertIn(key, words, f"{doc} does not name the key {key} of an entry of j1939_nodes")
            for key in keys_of(mappings["can external"]) | keys_of(mappings["ethernet external"]):
                self.assertIn(key, words, f"{doc} does not name the key {key} of a network's external")
            for key in keys_of(mappings["network codec"]):
                self.assertIn(key, words, f"{doc} does not name the key {key} of an entry of networks[].codecs")
            for key in keys_of(PEER):
                self.assertIn(key, spans, f"{doc} has no `{key}` (standalone peer definition keys)")

        for path in scenario_pages:
            doc = path.relative_to(ROOT).as_posix()
            spans = code_spans(path)
            words = {word for span in spans for word in re.findall(r"[A-Za-z0-9_]+", span)}
            for where, mapping in scenario_mappings().items():
                for key in keys_of(mapping):
                    if where in ("top", "step"):
                        self.assertTrue(any(s == key or s.startswith(key + ":") for s in spans),
                                        f"{doc} has no `{key}` (the tables of the file format)")
                    else:
                        self.assertIn(key, words, f"{doc} does not name the key {key} ({where})")
            for where, mapping in template_mappings().items():
                for key in keys_of(mapping):
                    if where == "template top":
                        self.assertTrue(any(s == key or s.startswith(key + ":") for s in spans),
                                        f"{doc} has no `{key}` (the template format)")
                    else:
                        self.assertIn(key, words, f"{doc} does not name the key {key} ({where})")

    def test_the_copies_of_the_template_are_the_schemas(self):
        # template/schema/ must not hold tracked duplicate copies in Git; scripts/package.py stages them.
        git_ls = subprocess.run(
            ["git", "ls-files", "template/schema"],
            cwd=ROOT,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
        if git_ls.returncode == 0:
            tracked = [ln for ln in git_ls.stdout.splitlines() if ln.strip()]
            self.assertEqual(tracked, [], f"template/schema must not hold tracked copies: {tracked}")

        scripts_dir = str(ROOT / "scripts")
        added = scripts_dir not in sys.path
        if added:
            sys.path.insert(0, scripts_dir)
        try:
            from _package import common as pkg_common
        finally:
            if added and scripts_dir in sys.path:
                sys.path.remove(scripts_dir)

        expected = {name: (ROOT / rel).resolve() for name, rel in TEMPLATE_SCHEMA_SOURCES.items()}
        actual = {name: Path(src).resolve() for name, src in pkg_common.TEMPLATE_SCHEMAS.items()}
        self.assertEqual(actual, expected)
        for name, src in actual.items():
            self.assertTrue(src.is_file(), f"canonical template schema source for {name} is missing: {src}")

        # Every YAML modeline under template/ must resolve to a schema staged by TEMPLATE_SCHEMAS.
        referenced: set[str] = set()
        for path in yaml_files():
            if not path.relative_to(ROOT).as_posix().startswith("template/"):
                continue
            first = path.read_text(encoding="utf-8").split("\n", 1)[0].rstrip("\r")
            match = MODELINE.match(first)
            if not match:
                continue
            target = (path.parent / match.group(1)).resolve()
            rel = target.relative_to((ROOT / "template" / "schema").resolve())
            self.assertEqual(len(rel.parts), 1, f"{path}: unexpected schema target {target}")
            referenced.add(rel.name)
        self.assertTrue(referenced, "expected at least one template YAML modeline referencing template/schema/")
        self.assertTrue(
            referenced <= set(actual),
            f"scripts/_package/common.py TEMPLATE_SCHEMAS is missing template YAML targets: {sorted(referenced - set(actual))}",
        )

    def test_the_first_line_of_each_example_names_its_schema(self):
        seen = 0
        for path in yaml_files():
            relative = path.relative_to(ROOT).as_posix()
            if relative.startswith("gui/server/tests/"):
                continue  # what a test gives the launcher, not an example to write from
            text = path.read_text(encoding="utf-8")
            kind = kind_of(load(text))
            if kind is None:
                continue
            seen += 1
            in_template = relative.startswith("template/")
            target = (ROOT / "template" / "schema" / kind if in_template
                      else ROOT / "gui" / "protocol" / kind if kind == "dashboard.schema.json" else SCHEMA_DIR / kind)
            wanted = Path(os.path.relpath(target, path.parent)).as_posix()
            first = text.split("\n", 1)[0].rstrip("\r")
            match = MODELINE.match(first)
            self.assertTrue(match and match.group(1) == wanted,
                            f"{relative}: the first line must be '# yaml-language-server: $schema={wanted}' (editors "
                            "complete and check the file with it); it is " + repr(first))
        self.assertGreater(seen, 6)



@needs_launcher
class SchemaAndLauncher(unittest.TestCase):
    maxDiff = None

    @classmethod
    def setUpClass(cls):
        if not Path(LAUNCH).is_file():
            raise AssertionError(f"VEHICLE_SIL_LAUNCH_EXE is {LAUNCH!r}, which is not a file: build vehicle_sil_launch")
        cls.temporary = tempfile.TemporaryDirectory(prefix="vehicle-sil-schema-")
        cls.launcher = Launcher(Path(cls.temporary.name))

    @classmethod
    def tearDownClass(cls):
        cls.temporary.cleanup()

    def same_keys(self, where: str, schema_keys: set[str], launcher_keys: set[str], file: str):
        self.assertEqual(schema_keys, launcher_keys,
                         f"{where}: schema/{file} and the launcher know different keys (only in the schema: "
                         f"{sorted(schema_keys - launcher_keys)}; only in the launcher: "
                         f"{sorted(launcher_keys - schema_keys)}): add or remove them in the schema, with a description")

    def test_the_keys_of_the_configuration_are_the_launchers(self):
        probes = {
            "top": CONFIG_HEAD + P + "zz_probe: 1\n",
            "network": "vehicle_sil_simulation: 3\nnetworks:\n  - { name: Body, kind: can, zz_probe: 1 }\n" + P,
            "participant": CONFIG_HEAD + P + "    zz_probe: 1\n",
            "variable": CONFIG_HEAD + P + "    variables: { a.b: { from: x, zz_probe: 1 } }\n",
            "variant": CONFIG_HEAD + P + "variants: { small: { zz_probe: 1 } }\n",
            "variant participant": CONFIG_HEAD + P + "variants: { small: { participants: { Tool: { zz_probe: 1 } } } }\n",
            "j1939 node": CONFIG_HEAD + P + "    j1939_nodes: [{ network: Body, zz_probe: 1 }]\n",
            "can external": CONFIG_HEAD.replace("can }", "can, external: { zz_probe: 1 } }") + P,
            "ethernet external": CONFIG_HEAD.replace("can }", "ethernet, external: { zz_probe: 1 } }") + P,
            "network codec": CONFIG_HEAD.replace("can }", "can, codecs: [{ file: bus.yaml, zz_probe: 1 }] }") + P,
            "fault": CONFIG_HEAD + P + "faults: [{ network: Body, participant: Tool, direction: both, from_ms: 0, until_ms: 100, zz_probe: 1 }]\n",
        }
        mappings = simulation_mappings()
        self.assertEqual(set(probes), set(mappings))
        workers = min(os.cpu_count() or 4, 4)
        with ThreadPoolExecutor(max_workers=workers) as pool:
            checked = list(pool.map(lambda item: (item[0], self.launcher.configuration(item[1])), probes.items()))
        for where, errors in checked:
            self.same_keys(where, keys_of(mappings[where]), self.launcher.keys_at(errors),
                           "simulation.schema.json")

    def test_the_keys_of_a_scenario_are_the_launchers(self):
        probes = {
            "top": S + SET + "zz_probe: 1\n",
            "case": S + SET + "cases: { a: { zz_probe: 1 } }\n",
            "codec": "vehicle_sil_scenario: 2\ncodecs: [{ network: J1939_CAN, file: codecs/test.yaml, zz_probe: 1 }]\nsteps:\n" + SET,
            "step": S + SET + "    zz_probe: 1\n",
            "comparison": S + "  - expect: { Engine.engine.speed: { ge: 0, zz_probe: 1 } }\n",
            "variable reference": S + "  - expect: { Dashboard.dashboard.engine_speed: { variable: Engine.engine.speed, zz_probe: 1 } }\n",
            "ramp": S + "  - ramp: { Engine.engine.throttle: { to: 5, over_ms: 10, zz_probe: 1 } }\n",
            "wave": S + "  - wave: { Engine.engine.throttle: { sine: { amplitude: 1, period_ms: 100 }, for_ms: 100, zz_probe: 1 } }\n",
            **{f"wave {shape}": S + "  - wave: { Engine.engine.throttle: { " + shape + ": { " + keys + ", zz_probe: 1 }, for_ms: 100 } }\n"
               for shape, keys in WAVE_SHAPES_WITH_KEYS.items()},
            "wave points file": S + "  - wave: { Engine.engine.throttle: { points: { file: points.csv, value: throttle, zz_probe: 1 } } }\n",
            "input": "vehicle_sil_scenario: 2\ninputs: { Engine.engine.throttle: { dither: { triangle: { amplitude: 1, period_ms: 100 } }, "
                     "zz_probe: 1 } }\nsteps:\n" + SET,
            "dither": S + "  - dither: { Engine.engine.throttle: { triangle: { amplitude: 1, period_ms: 100 }, zz_probe: 1 } }\n",
            "expect_can": S + "  - within_ms: 50\n    expect_can: { network: J1939_CAN, j1939: { pgn: 0xEF00 }, match: first, zz_probe: 1 }\n",
            "expect_can j1939": S + "  - within_ms: 50\n    expect_can: { network: J1939_CAN, j1939: { pgn: 0xEF00, zz_probe: 1 }, match: first }\n",
            "expect_can raw": S + "  - within_ms: 50\n    expect_can: { network: J1939_CAN, raw: { id: 0x123, zz_probe: 1 }, match: first }\n",
            "expect_can signal": "vehicle_sil_scenario: 2\ncodecs: [{ network: J1939_CAN, file: codecs/test.yaml }]\nsteps:\n"
                                 "  - within_ms: 50\n    expect_can: { network: J1939_CAN, j1939: { message: SpeedResp }, match: first, "
                                 "expect: { Speed: { ge: 0, zz_probe: 1 } } }\n",
            "parallel": S + "  - parallel: { branches: [{ steps: [{ set: { Engine.engine.throttle: 10 } }] }], zz_probe: 1 }\n",
            "parallel branch": S + "  - parallel: { branches: [{ steps: [{ set: { Engine.engine.throttle: 10 } }], zz_probe: 1 }] }\n",
            "fault": "vehicle_sil_scenario: 2\nfaults: [{ network: J1939_CAN, participant: Engine, direction: both, from_ms: 0, until_ms: 100, zz_probe: 1 }]\nsteps:\n" + SET,
        }
        mappings = scenario_mappings()
        self.assertEqual(set(probes), set(mappings))
        workers = min(os.cpu_count() or 4, 4)
        with ThreadPoolExecutor(max_workers=workers) as pool:
            checked = list(pool.map(lambda item: (item[0], self.launcher.scenario(item[1])), probes.items()))
        for where, errors in checked:
            self.same_keys(where, keys_of(mappings[where]), self.launcher.keys_at(errors),
                           "scenario.schema.json")

    def test_the_keys_of_a_peer_are_the_launchers(self):
        errors = self.launcher.peer("vehicle_sil_peer: 1\nname: Tool\ncommand: ['@EXE@']\nzz_probe: 1\n")
        self.same_keys("peer top", keys_of(PEER), self.launcher.keys_at(errors), "peer.schema.json")

    def test_the_keys_of_a_template_are_the_launchers(self):
        probes = {
            "template top": "vehicle_sil_scenario_template: 2\nzz_probe: 1\nsteps:\n" + SET,
            "template parameter": "vehicle_sil_scenario_template: 2\nparameters:\n  p:\n    type: integer\n    zz_probe: 1\n"
                                  "steps:\n  - set: { Engine.engine.throttle: \"${p}\" }\n",
        }
        mappings = template_mappings()
        self.assertEqual(set(probes), set(mappings))
        for where, text in probes.items():
            self.same_keys(where, keys_of(mappings[where]), self.launcher.keys_at(self.launcher.template(text)),
                           "scenario-template.schema.json")

    def test_the_kinds_of_step_are_the_launchers(self):
        errors = self.launcher.scenario(S + "  - at_ms: 0\n")
        said = [re.search(r"give it one of (.*)$", e["message"]) for e in errors]
        said = [m.group(1) for m in said if m]
        self.assertEqual(len(said), 1, f"the launcher does not list the kinds of step any more: {errors}")
        self.same_keys("the kinds of step (definitions.step.oneOf)", set(step_kinds()), listed(said[0]),
                       "scenario.schema.json")

    def test_the_kinds_of_network_are_the_launchers(self):
        errors = self.launcher.configuration(CONFIG_HEAD.replace("can", "zz") + P)
        said = [re.search(r"kind is 'zz': write (.*) \(the kinds of network there are\)$", e["message"]) for e in errors]
        said = [m.group(1) for m in said if m]
        self.assertEqual(len(said), 1, f"the launcher does not list the kinds of network any more: {errors}")
        kinds = SIMULATION["properties"]["networks"]["items"]["properties"]["kind"]["enum"]
        self.same_keys("networks[].kind", set(kinds), listed(said[0]), "simulation.schema.json")

    def test_the_roles_of_a_participant_are_the_launchers(self):
        errors = self.launcher.configuration(CONFIG_HEAD + P + "    role: zz\n")
        said = [re.search(r"role is 'zz': write (.*?) \(", e["message"]) for e in errors]
        said = [m.group(1) for m in said if m]
        self.assertEqual(len(said), 1, f"the launcher does not list the roles any more: {errors}")
        roles = SIMULATION["properties"]["participants"]["items"]["properties"]["role"]["enum"]
        self.same_keys("participants[].role", set(roles), listed(said[0]), "simulation.schema.json")

    def test_the_launcher_reads_what_the_schema_accepts_and_refuses_what_it_refuses(self):
        workers = min(os.cpu_count() or 4, 4)
        with ThreadPoolExecutor(max_workers=workers) as pool:
            for name, samples, ask in (("configuration", CONFIG_SAMPLES, self.launcher.configuration),
                                       ("peer", PEER_SAMPLES, self.launcher.peer),
                                       ("scenario", SCENARIO_SAMPLES, self.launcher.scenario),
                                       ("template", TEMPLATE_SAMPLES, self.launcher.template)):
                results = list(pool.map(lambda sample: (sample, ask(sample[1])), samples))
                for (what, text, verdict), raw_errors in results:
                    errors = [f"{e['code']}: {e['message']}" for e in raw_errors]
                    if verdict == "valid":
                        self.assertEqual(errors, [], f"{name} sample '{what}': the schema accepts it, the launcher does "
                                                     f"not; correct the sample or the schema\n{text}")
                    else:
                        self.assertNotEqual(errors, [],
                                            f"{name} sample '{what}' ({verdict}): the launcher reads it without an error; "
                                            + ("the schema refuses a file that is right: loosen the schema"
                                               if verdict == "invalid" else "it is not a mistake any more: remove the sample")
                                            + f"\n{text}")



@unittest.skipUnless(EXAMPLE_DIR, "VEHICLE_SIL_EXAMPLE_DIR is not set: the copies of the examples in the build "
                                  "directory are left out (CTest runs it)")
class SchemaOfTheBuiltExamples(unittest.TestCase):
    """CMake copies the YAML files of the examples next to their executables, with the first line as it is."""

    def test_the_first_line_of_each_copy_in_the_build_directory_leads_to_its_schema(self):
        built = Path(EXAMPLE_DIR).resolve().parent  # <build>/examples
        sources = {"simulation.schema.json": SCHEMA_DIR, "peer.schema.json": SCHEMA_DIR,
                   "scenario.schema.json": SCHEMA_DIR, "scenario-template.schema.json": SCHEMA_DIR,
                   "dashboard.schema.json": ROOT / "gui" / "protocol"}
        seen = 0
        for path in sorted(built.rglob("*.yaml")):
            match = MODELINE.match(path.read_text(encoding="utf-8").split("\n", 1)[0].rstrip("\r"))
            if not match:
                continue
            seen += 1
            target = path.parent / match.group(1)
            where = f"{path}: the first line names {match.group(1)}"
            self.assertTrue(target.is_file(),
                            f"{where}, and there is no file {target.resolve()}: an editor cannot complete and check "
                            "this copy; copy the schema there at configure time (the foreach of schemas after the "
                            "examples in the top CMakeLists.txt)")
            self.assertIn(target.name, sources, f"{where}, which is not a schema of this repository")
            self.assertEqual(target.read_bytes(), (sources[target.name] / target.name).read_bytes(),
                             f"{where}, and {target.resolve()} is not {sources[target.name] / target.name} any more: "
                             "configure again (cmake --preset <preset>)")
        self.assertGreater(seen, 3, f"{built} has no copies of the examples' YAML files that name a schema: is "
                                    "VEHICLE_SIL_EXAMPLE_DIR the directory of the built examples/ecu_main?")



if __name__ == "__main__":
    if "--sync" in sys.argv[1:]:
        changed = sync_schemas(ROOT)
        if changed:
            print("synced:", ", ".join(changed))
        else:
            print("schemas are already in sync")
        sys.exit(0)
    unittest.main(verbosity=2)
