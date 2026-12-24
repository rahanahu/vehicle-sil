# SPDX-License-Identifier: MIT
"""Shared schema loading, validation helpers, and launcher test harness for tests/schema/."""

from __future__ import annotations

import copy
import json
import os
import re
import subprocess
import sys
import threading
import unittest
from pathlib import Path

import jsonschema

ROOT = Path(__file__).resolve().parents[2]
_PYTHON_SRC = str(ROOT / "python")
if _PYTHON_SRC not in sys.path:
    sys.path.insert(0, _PYTHON_SRC)

from vehicle_sil_control.yaml_contract import YamlContractError, parse_yaml

SCHEMA_DIR = ROOT / "schema"
SIMULATION = json.loads((SCHEMA_DIR / "simulation.schema.json").read_text(encoding="utf-8"))
PEER = json.loads((SCHEMA_DIR / "peer.schema.json").read_text(encoding="utf-8"))
SCENARIO = json.loads((SCHEMA_DIR / "scenario.schema.json").read_text(encoding="utf-8"))
SCENARIO_TEMPLATE = json.loads((SCHEMA_DIR / "scenario-template.schema.json").read_text(encoding="utf-8"))
TIMELINE = json.loads((SCHEMA_DIR / "timeline.schema.json").read_text(encoding="utf-8"))
RUN_REQUEST = json.loads((SCHEMA_DIR / "run-request.schema.json").read_text(encoding="utf-8"))
CONTROL_METRICS = json.loads((SCHEMA_DIR / "control-metrics.schema.json").read_text(encoding="utf-8"))
BENCHMARK_REPORT = json.loads((SCHEMA_DIR / "benchmark-report.schema.json").read_text(encoding="utf-8"))
PROJECT = json.loads((SCHEMA_DIR / "project.schema.json").read_text(encoding="utf-8"))
DASHBOARD = json.loads((ROOT / "gui" / "protocol" / "dashboard.schema.json").read_text(encoding="utf-8"))
CODEC = json.loads((SCHEMA_DIR / "codec.schema.json").read_text(encoding="utf-8"))
TIMELINE_REFERENCES = ROOT / "tests" / "launch" / "timeline"
TIMELINE_PAGE_FIXTURES = ROOT / "gui" / "timeline" / "tests" / "fixtures"
MODELINE = re.compile(r"^# yaml-language-server: \$schema=(\S+)$")
LAUNCH = os.environ.get("VEHICLE_SIL_LAUNCH_EXE", "")
EXAMPLE_DIR = os.environ.get("VEHICLE_SIL_EXAMPLE_DIR", "")
needs_launcher = unittest.skipUnless(
    LAUNCH, "VEHICLE_SIL_LAUNCH_EXE is not set: the comparison with the launcher is left out (CTest runs it)")


KINDS = {
    "vehicle_sil_simulation": "simulation.schema.json",
    "vehicle_sil_peer": "peer.schema.json",
    "vehicle_sil_scenario": "scenario.schema.json",
    "vehicle_sil_scenario_template": "scenario-template.schema.json",
    "vehicle_sil_dashboard": "dashboard.schema.json",
    "vehicle_sil_project": "project.schema.json",
    "vehicle_sil_codec": "codec.schema.json",
}


def load(text: str):
    return parse_yaml(text).to_python()


def problems(schema: dict, data) -> list[str]:
    """What the schema says against `data`, one line a problem ('' at the top)."""
    validator_cls = (
        jsonschema.Draft202012Validator
        if schema.get("$schema") == "https://json-schema.org/draft/2020-12/schema"
        else jsonschema.Draft7Validator
    )
    validator = validator_cls(schema)
    return sorted(f"{'/'.join(str(p) for p in e.absolute_path)}: {e.message}" for e in validator.iter_errors(data))


def without_required(schema: dict) -> dict:
    """The schema for a part of a file, as documents show them: the keys at the top may be missing."""
    out = copy.deepcopy(schema)
    out.pop("required", None)
    return out


# --- the mappings of the schemas ------------------------------------------------------------------------------


def resolve(schema: dict, node: dict) -> dict:
    while "$ref" in node:
        target = schema
        for part in node["$ref"].removeprefix("#/").split("/"):
            target = target[part]
        node = target
    return node


def keys_of(mapping: dict) -> set[str]:
    return set(mapping["properties"])


def documents() -> list[Path]:
    """Every page of the manual, English and Japanese (docs/ja/, README.ja.md)."""
    return sorted([*(ROOT / "docs").rglob("*.md"), *ROOT.glob("README*.md"), *(ROOT / "template").glob("README*.md"),
                   *(ROOT / "examples").rglob("README*.md")])


def pages(document: str) -> list[Path]:
    """The English page docs/<document> and its Japanese page, those that exist."""
    return [p for p in (ROOT / "docs" / document, ROOT / "docs" / "ja" / document) if p.is_file()]


# output), Engine.ecu.connected (bool input), Dashboard.dashboard.engine_lost (bool output). The launcher checks them
# with this configuration, as its variant small (@DIR@: the directory of the built example).
SCENARIO_CONFIG = (
    "vehicle_sil_simulation: 3\nnetworks:\n  - { name: J1939_CAN, kind: can }\nparticipants:\n"
    "  - name: Engine\n    command: ['@DIR@/engine/vehicle_sil_engine_ecu']\n"
    "    variables: { engine.turbo: { absent: true } }\n"
    "  - name: Dashboard\n    command: ['@DIR@/dashboard/vehicle_sil_dashboard_ecu']\n"
    "variants: { small: {}, \"7\": {} }\nparams: { from_configuration: 20 }\n")


def _launcher_env() -> dict[str, str]:
    """Environment for invoking LAUNCH from a build tree where sibling tools live beside tools/launch."""
    env = os.environ.copy()
    if LAUNCH:
        sibling = Path(LAUNCH).resolve().parent.parent / "can_bus_simulator"
        if sibling.is_dir():
            path = env.get("PATH", "")
            parts = path.split(os.pathsep) if path else []
            s = str(sibling)
            if s not in parts:
                env["PATH"] = s + (os.pathsep + path if path else "")
    return env


def check(*arguments: str) -> dict:
    """The report of `vehicle_sil_launch check <arguments> --json`."""
    proc = subprocess.run([LAUNCH, "check", *arguments, "--json"], capture_output=True, text=True, encoding="utf-8",
                          stdin=subprocess.DEVNULL, timeout=120, env=_launcher_env())
    try:
        return json.loads(proc.stdout)
    except json.JSONDecodeError:
        raise AssertionError(f"vehicle_sil_launch check {' '.join(arguments)} --json wrote no JSON (exit code "
                             f"{proc.returncode}):\n{proc.stdout[:500]}\n{proc.stderr[:500]}") from None


def errors_of(report: dict) -> list[dict]:
    return [f for f in report["findings"] if f["severity"] == "error"]


def listed(text: str) -> set[str]:
    """'a, b or c' and 'a, b, c' as a set."""
    return {word for word in re.split(r", | or ", text) if word}


class Launcher:
    """Files in a directory of their own, and what `check` says of them."""

    def __init__(self, directory: Path):
        self.directory = directory
        self.count = 0
        self._lock = threading.RLock()
        self.scenario_configuration: Path | None = None
        self.scenario_descriptions: Path | None = None
        # The points file the samples name (points: { file: points.csv }), beside the scenarios.
        (directory / "points.csv").write_text("time,throttle,connected\n0,0,false\n100,50,true\n", encoding="utf-8", newline="\n")
        (directory / "templates").mkdir(exist_ok=True)
        (directory / "templates" / "noop.yaml").write_text(
            "vehicle_sil_scenario_template: 2\n"
            "parameters:\n"
            "  ms: { type: integer, default: 10 }\n"
            "  label: { type: string, default: ok }\n"
            "steps:\n"
            "  - name: \"${label}\"\n"
            "    after_ms: ${ms}\n"
            "    set: { Engine.engine.throttle: 5 }\n",
            encoding="utf-8",
            newline="\n",
        )
        (directory / "codecs").mkdir(exist_ok=True)
        (directory / "codecs" / "test.yaml").write_text(
            "vehicle_sil_codec: 1\n"
            "indicators: j1939\n"
            "messages:\n"
            "  - name: SpeedResp\n"
            "    pgn: 0xEF00\n"
            "    length: 8\n"
            "    signals:\n"
            "      - name: Speed\n"
            "        start_bit: 8\n"
            "        length: 16\n"
            "        scale: 1\n"
            "        offset: 0\n"
            "        unit: rpm\n"
            "      - name: Mode\n"
            "        start_bit: 24\n"
            "        length: 2\n"
            "        values:\n"
            "          Off: 0\n"
            "          On: 1\n"
            "  - name: RawStd11\n"
            "    can_id: 0x123\n"
            "    extended: false\n"
            "    length: 8\n"
            "    signals:\n"
            "      - name: Counter\n"
            "        start_bit: 0\n"
            "        length: 8\n"
            "        indicators: none\n"
            "  - name: RawExt29\n"
            "    can_id: 0x123456\n"
            "    extended: true\n"
            "    length: 8\n"
            "    signals:\n"
            "      - name: Torque\n"
            "        start_bit: 0\n"
            "        length: 16\n"
            "        signed: true\n"
            "        scale: 0.1\n"
            "        offset: 0\n"
            "        indicators: none\n",
            encoding="utf-8",
            newline="\n",
        )
        (directory / "codecs" / "extra.yaml").write_text(
            "vehicle_sil_codec: 1\n"
            "indicators: j1939\n"
            "messages:\n"
            "  - name: ExtraMsg\n"
            "    pgn: 0xFF99\n"
            "    length: 8\n"
            "    signals:\n"
            "      - name: Val\n"
            "        start_bit: 0\n"
            "        length: 8\n",
            encoding="utf-8",
            newline="\n",
        )
        # Non-conflicting codec files referenced by the valid simulation networks[].codecs sample.
        (directory / "codecs" / "j1939.yaml").write_text(
            "vehicle_sil_codec: 1\n"
            "indicators: j1939\n"
            "messages:\n"
            "  - name: NetJ1939Msg\n"
            "    pgn: 0xFF81\n"
            "    length: 8\n"
            "    signals:\n"
            "      - { name: S1, start_bit: 0, length: 8 }\n",
            encoding="utf-8",
            newline="\n",
        )
        (directory / "codecs" / "bus.dbc").write_text(
            "VERSION \"\"\nBO_ 257 BusMsg: 8 ECU\n SG_ BusSig : 0|8@1+ (1,0) [0|255] \"\" Vector__XXX\n",
            encoding="utf-8",
            newline="\n",
        )
        (directory / "codecs" / "raw.dbc").write_text(
            "VERSION \"\"\nBO_ 258 RawMsg: 8 ECU\n SG_ RawSig : 0|8@1+ (1,0) [0|255] \"\" Vector__XXX\n",
            encoding="utf-8",
            newline="\n",
        )
        (directory / "codecs" / "pgn.dbc").write_text(
            "VERSION \"\"\nBO_ 2566865424 PgnMsg: 8 ECU\n SG_ PgnSig : 0|8@1+ (1,0) [0|255] \"\" Vector__XXX\n",
            encoding="utf-8",
            newline="\n",
        )
        (directory / "codecs" / "auto.dbc").write_text(
            "VERSION \"\"\nBO_ 259 AutoMsg: 8 ECU\n SG_ AutoSig : 0|8@1+ (1,0) [0|255] \"\" Vector__XXX\n",
            encoding="utf-8",
            newline="\n",
        )
        (directory / "peers").mkdir(exist_ok=True)
        (directory / "peers" / "tool.yaml").write_text(
            f"vehicle_sil_peer: 1\nname: Tool\ncommand: [{LAUNCH!r}]\n",
            encoding="utf-8",
            newline="\n",
        )

    def write(self, text: str) -> Path:
        with self._lock:
            self.count += 1
            count = self.count
        path = self.directory / f"file{count}.yaml"
        path.write_text(text.replace("@EXE@", LAUNCH), encoding="utf-8", newline="\n")
        return path

    def configuration(self, text: str) -> list[dict]:
        # A file with variants is checked as one of them (without --variant, check says only that).
        try:
            data = load(text)
        except YamlContractError:
            data = None
        variants = data.get("variants") if isinstance(data, dict) else None
        names = [name for name in variants if not name.startswith("-")] if isinstance(variants, dict) else []
        return errors_of(check(str(self.write(text)), *(["--variant", names[0]] if names else [])))

    def peer(self, text: str) -> list[dict]:
        """Checks a standalone peer definition (vehicle_sil_peer: 1) by referencing it from a minimal vehicle config."""
        with self._lock:
            self.count += 1
            count = self.count
        peer_path = self.directory / "peers" / f"peer{count}.yaml"
        peer_path.write_text(text.replace("@EXE@", LAUNCH), encoding="utf-8", newline="\n")
        wrapper = (
            "vehicle_sil_simulation: 3\n"
            "networks:\n  - { name: Body, kind: can }\n"
            "participants:\n"
            f"  - peer: peers/peer{count}.yaml\n"
            "    describe: false\n"
        )
        return errors_of(check(str(self.write(wrapper))))

    def _ensure_scenario_configuration(self) -> tuple[Path, Path]:
        """Write SCENARIO_CONFIG once, run live --describe on its real ECUs once, and reuse the saved descriptions."""
        if not EXAMPLE_DIR or not (Path(EXAMPLE_DIR) / "simulation.yaml").is_file():
            raise AssertionError("VEHICLE_SIL_EXAMPLE_DIR must be the directory of the built examples/ecu_main "
                                 f"(simulation.yaml next to its ECUs), not {EXAMPLE_DIR!r}")
        with self._lock:
            if self.scenario_configuration is None:
                self.scenario_configuration = self.write(SCENARIO_CONFIG.replace("@DIR@", str(Path(EXAMPLE_DIR).resolve())))
                descriptions = self.directory / "scenario_descriptions.json"
                report = check(str(self.scenario_configuration), "--variant", "small",
                               "--write-descriptions", str(descriptions))
                if errors_of(report):
                    raise AssertionError(f"the configuration the scenarios are checked with has errors: {errors_of(report)}")
                participants = report.get("participants", [])
                if not participants or any(p.get("status") != "described" for p in participants):
                    raise AssertionError(f"expected every participant in SCENARIO_CONFIG to be described live: {participants}")
                if not descriptions.is_file():
                    raise AssertionError(f"check --write-descriptions did not write {descriptions}")
                self.scenario_descriptions = descriptions
            assert self.scenario_descriptions is not None
            return self.scenario_configuration, self.scenario_descriptions

    @staticmethod
    def _assert_descriptions_used(report: dict) -> None:
        unused = [f for f in report["findings"] if f["code"] == "descriptions-not-used"]
        if unused:
            raise AssertionError(f"saved --describe cache was not used: {unused}")
        undescribed = [p["name"] for p in report.get("participants", []) if p.get("status") == "not_described"]
        if undescribed:
            raise AssertionError(f"saved --describe cache left participants undescribed: {undescribed}")

    def scenario(self, text: str) -> list[dict]:
        scenario_configuration, scenario_descriptions = self._ensure_scenario_configuration()
        try:
            data = load(text)
        except YamlContractError:
            data = None
        case_names = []
        if isinstance(data, dict) and isinstance(data.get("cases"), dict):
            case_names = [
                k for k in data["cases"]
                if isinstance(k, str) and k and not k.startswith("--") and not any(ord(c) < 0x20 or ord(c) == 0x7F for c in k)
            ]
        report = check(str(scenario_configuration), "--variant", "small",
                       "--descriptions", str(scenario_descriptions),
                       "--scenario", str(self.write(text)),
                       *(["--case", case_names[0]] if case_names else []))
        self._assert_descriptions_used(report)
        return errors_of(report)

    def template(self, text: str) -> list[dict]:
        scenario_configuration, scenario_descriptions = self._ensure_scenario_configuration()
        with self._lock:
            self.count += 1
            count = self.count
        tpl_path = self.directory / "templates" / f"tpl{count}.yaml"
        tpl_path.write_text(text.replace("@EXE@", LAUNCH), encoding="utf-8", newline="\n")
        args: dict[str, object] = {}
        try:
            data = load(text)
        except YamlContractError:
            data = None
        if isinstance(data, dict) and isinstance(data.get("parameters"), dict):
            for pname, pdef in data["parameters"].items():
                if not isinstance(pdef, dict) or "default" in pdef:
                    continue
                vals = pdef.get("values")
                if isinstance(vals, list) and vals:
                    args[pname] = vals[0]
                else:
                    ptype = pdef.get("type")
                    args[pname] = False if ptype == "boolean" else 0 if ptype in ("integer", "number") else "ok"
        call = {"template": f"templates/tpl{count}.yaml"}
        if args:
            call["params"] = args
        wrapper = {"vehicle_sil_scenario": 2, "steps": [call]}
        wrapper_path = self.directory / f"wrap{count}.yaml"
        wrapper_path.write_text(json.dumps(wrapper), encoding="utf-8", newline="\n")
        report = check(str(scenario_configuration), "--variant", "small",
                       "--descriptions", str(scenario_descriptions),
                       "--scenario", str(wrapper_path))
        self._assert_descriptions_used(report)
        return errors_of(report)

    def keys_at(self, errors: list[dict]) -> set[str]:
        """The keys the launcher lists in the error of the unknown key zz_probe."""
        messages = [e["message"] for e in errors if e["code"] == "unknown-key" and "'zz_probe'" in e["message"]]
        if len(messages) != 1:
            raise AssertionError(f"expected one unknown-key error about zz_probe, got {[e['message'] for e in errors]}")
        match = re.search(r"the keys here \((.*)\)$|\(the keys here: (.*)\)$", messages[0])
        if not match:
            raise AssertionError(f"the message of unknown-key does not list the keys any more: {messages[0]}")
        return listed(match.group(1) or match.group(2))
