# SPDX-License-Identifier: MIT
"""Schema and loader contract tests for project, dashboard, and CAN codec schemas."""

from __future__ import annotations

import re
import tempfile
import unittest
from pathlib import Path
import sys

_SCHEMA_TESTS_DIR = str(Path(__file__).resolve().parent)
if _SCHEMA_TESTS_DIR not in sys.path:
    sys.path.insert(0, _SCHEMA_TESTS_DIR)

from _schema_support import (
    CODEC,
    DASHBOARD,
    PROJECT,
    ROOT,
    keys_of,
    load,
    pages,
    problems,
)


PROJECT_SAMPLES = [
    ("minimal", "vehicle_sil_project: 2\n", "valid"),
    ("with YAML 1.2 directive", "%YAML 1.2\n---\nvehicle_sil_project: 2\n", "valid"),
    ("empty paths mapping", "vehicle_sil_project: 2\npaths: {}\n", "valid"),
    (
        "all fields with list scenarios",
        "vehicle_sil_project: 2\n"
        "simulation: configs/bench/simulation.yaml\n"
        "paths:\n"
        "  scenarios:\n"
        "    - scenarios/common\n"
        "    - configs/bench/scenarios\n"
        "  dashboard: dashboards/bench.dashboard.yaml\n"
        "  recordings: recordings\n",
        "valid",
    ),
    (
        "string form of paths.scenarios and yml/YAML suffixes",
        "vehicle_sil_project: 2\n"
        "simulation: sim.YML\n"
        "paths:\n"
        "  scenarios: shared/sc\n"
        "  dashboard: dashboards/main.YAML\n"
        "  recordings: out/recordings\n",
        "valid",
    ),
    (
        "YAML 1.2 plain words on/off/yes/no as directory names",
        "vehicle_sil_project: 2\npaths:\n  scenarios: [on, off, yes, no]\n  recordings: on\n",
        "valid",
    ),
    (
        "duplicate entries in paths.scenarios are accepted and deduplicated",
        "vehicle_sil_project: 2\npaths:\n  scenarios: [scenarios/common, scenarios/common]\n",
        "valid",
    ),
    (
        "max 32 scenario directories",
        "vehicle_sil_project: 2\npaths:\n  scenarios: [" + ", ".join(f"d{i}" for i in range(32)) + "]\n",
        "valid",
    ),
    (
        "nested file named vehicle-sil.yaml is allowed",
        "vehicle_sil_project: 2\nsimulation: sub/vehicle-sil.yaml\n",
        "valid",
    ),
    ("missing version", "simulation: simulation.yaml\n", "invalid"),
    ("legacy version 1", "vehicle_sil_project: 1\n", "invalid"),
    ("wrong version 3", "vehicle_sil_project: 3\n", "invalid"),
    ("wrong version 0", "vehicle_sil_project: 0\n", "invalid"),
    ("float version 2.0", "vehicle_sil_project: 2.0\n", "contract"),
    ("string version", "vehicle_sil_project: '2'\n", "invalid"),
    ("boolean version", "vehicle_sil_project: true\n", "invalid"),
    ("unknown top-level key", "vehicle_sil_project: 2\nextra: true\n", "invalid"),
    ("$schema key is rejected", "vehicle_sil_project: 2\n$schema: schema/project.schema.json\n", "invalid"),
    ("paths as list", "vehicle_sil_project: 2\npaths: []\n", "invalid"),
    ("unknown key under paths", "vehicle_sil_project: 2\npaths:\n  unknown: x\n", "invalid"),
    ("empty scenarios list", "vehicle_sil_project: 2\npaths:\n  scenarios: []\n", "invalid"),
    (
        "more than 32 scenario directories",
        "vehicle_sil_project: 2\npaths:\n  scenarios: [" + ", ".join(f"d{i}" for i in range(33)) + "]\n",
        "invalid",
    ),
    ("empty scenarios string", "vehicle_sil_project: 2\npaths:\n  scenarios: ''\n", "invalid"),
    ("whitespace-only scenarios string", "vehicle_sil_project: 2\npaths:\n  scenarios: '   '\n", "invalid"),
    ("numeric scenario entry", "vehicle_sil_project: 2\npaths:\n  scenarios: [123]\n", "invalid"),
    ("mapping scenarios", "vehicle_sil_project: 2\npaths:\n  scenarios: {a: b}\n", "invalid"),
    ("non-string dashboard", "vehicle_sil_project: 2\npaths:\n  dashboard: 42\n", "invalid"),
    ("non-string recordings", "vehicle_sil_project: 2\npaths:\n  recordings: true\n", "invalid"),
    ("null recordings", "vehicle_sil_project: 2\npaths:\n  recordings: null\n", "invalid"),
    ("non-string simulation", "vehicle_sil_project: 2\nsimulation: []\n", "invalid"),
    ("non-YAML simulation", "vehicle_sil_project: 2\nsimulation: notes.txt\n", "invalid"),
    ("non-YAML dashboard", "vehicle_sil_project: 2\npaths:\n  dashboard: notes.txt\n", "invalid"),
    ("simulation cannot name vehicle-sil.yaml", "vehicle_sil_project: 2\nsimulation: vehicle-sil.yaml\n", "invalid"),
    ("simulation cannot name VEHICLE-SIL.YAML", "vehicle_sil_project: 2\nsimulation: VEHICLE-SIL.YAML\n", "invalid"),
    ("dashboard cannot name vehicle-sil.yaml", "vehicle_sil_project: 2\npaths:\n  dashboard: vehicle-sil.yaml\n", "invalid"),
    ("parent traversal in scenarios", "vehicle_sil_project: 2\npaths:\n  scenarios: ../outside\n", "invalid"),
    ("nested parent traversal in simulation", "vehicle_sil_project: 2\nsimulation: a/../sim.yaml\n", "invalid"),
    ("dot segment in scenarios", "vehicle_sil_project: 2\npaths:\n  scenarios: ./scenarios\n", "invalid"),
    ("trailing slash in recordings", "vehicle_sil_project: 2\npaths:\n  recordings: recordings/\n", "invalid"),
    ("empty segment in scenarios", "vehicle_sil_project: 2\npaths:\n  scenarios: scenarios//a\n", "invalid"),
    ("absolute path in simulation", "vehicle_sil_project: 2\nsimulation: /etc/sim.yaml\n", "invalid"),
    ("drive letter in scenarios", "vehicle_sil_project: 2\npaths:\n  scenarios: 'C:/scenarios'\n", "invalid"),
    ("colon in recordings", "vehicle_sil_project: 2\npaths:\n  recordings: 'rec:stream'\n", "invalid"),
    ("backslash in scenarios", "vehicle_sil_project: 2\npaths:\n  scenarios: 'scenarios\\\\common'\n", "invalid"),
    ("hidden directory in scenarios", "vehicle_sil_project: 2\npaths:\n  scenarios: .hidden/scenarios\n", "invalid"),
    ("hidden file in dashboard", "vehicle_sil_project: 2\npaths:\n  dashboard: dashboards/.secret.yaml\n", "invalid"),
    ("oversized path > 1024 chars", "vehicle_sil_project: 2\nsimulation: " + "a" * 1025 + ".yaml\n", "invalid"),
    ("duplicate key", "vehicle_sil_project: 2\npaths: {}\npaths: {}\n", "contract"),
    ("forbidden leading-zero integer", "vehicle_sil_project: 2\npaths:\n  recordings: 010\n", "contract"),
    ("YAML 1.1 directive", "%YAML 1.1\n---\nvehicle_sil_project: 2\n", "contract"),
]


class ProjectSchema(unittest.TestCase):
    maxDiff = None

    @staticmethod
    def _import_project_modules():
        gui_src = str(ROOT / "gui" / "server" / "src")
        added = gui_src not in sys.path
        if added:
            sys.path.insert(0, gui_src)
        try:
            from vehicle_sil_gui import paths as gui_paths
            from vehicle_sil_gui import project as gui_project
            return gui_paths, gui_project
        finally:
            if added and gui_src in sys.path:
                sys.path.remove(gui_src)

    def test_samples_match_schema_and_project_loader(self):
        gui_paths, gui_project = self._import_project_modules()
        with tempfile.TemporaryDirectory(prefix="vehicle-sil-project-schema-") as tmp:
            root = Path(tmp)
            cfg_root = gui_paths.ConfigRoot(root)
            for what, text, verdict in PROJECT_SAMPLES:
                with self.subTest(sample=what, verdict=verdict):
                    (root / "vehicle-sil.yaml").write_text(text, encoding="utf-8", newline="\n")
                    if verdict == "valid":
                        said = problems(PROJECT, load(text))
                        self.assertEqual(said, [], f"{what}: schema should accept\n{text}")
                        loaded = gui_project.load_project(cfg_root)
                        self.assertIsNotNone(loaded, f"{what}: load_project() returned None")
                    elif verdict == "contract":
                        with self.assertRaises(
                            gui_project.ProjectConfigError,
                            msg=f"{what}: load_project() must reject contract violation\n{text}",
                        ):
                            gui_project.load_project(cfg_root)
                    else:
                        said = problems(PROJECT, load(text))
                        self.assertNotEqual(said, [], f"{what}: schema should refuse\n{text}")
                        with self.assertRaises(
                            gui_project.ProjectConfigError,
                            msg=f"{what}: schema refused it but load_project() accepted it\n{text}",
                        ):
                            gui_project.load_project(cfg_root)

    def test_template_project_file_is_valid_and_loads(self):
        tpl_project = ROOT / "template" / "vehicle-sil.yaml"
        self.assertTrue(tpl_project.is_file(), "template/vehicle-sil.yaml must exist")
        text = tpl_project.read_text(encoding="utf-8")
        self.assertEqual(problems(PROJECT, load(text)), [])
        gui_paths, gui_project = self._import_project_modules()
        cfg_root = gui_paths.ConfigRoot(ROOT / "template")
        loaded = gui_project.load_project(cfg_root)
        self.assertIsNotNone(loaded)
        assert loaded is not None
        self.assertEqual(loaded.simulation, "simulation.yaml")
        self.assertEqual(loaded.scenarios, ("scenarios",))
        self.assertIsNone(loaded.dashboard)
        self.assertIsNone(loaded.recordings)
        # Verify the configured default simulation resolves as a valid simulation configuration.
        self.assertEqual(cfg_root.configuration(loaded.simulation).relative, "simulation.yaml")

    def test_every_key_is_in_gui_documents(self):
        gui_pages = pages("gui.md")
        self.assertEqual(len(gui_pages), 2, "docs/gui.md or docs/ja/gui.md is missing")
        for path in gui_pages:
            doc = path.relative_to(ROOT).as_posix()
            spans = set(re.findall(r"`([^`\n]+)`", path.read_text(encoding="utf-8")))
            for key in keys_of(PROJECT):
                self.assertIn(key, spans, f"{doc} has no `{key}`")
            for key in keys_of(PROJECT["properties"]["paths"]):
                self.assertIn(f"paths.{key}", spans, f"{doc} has no `paths.{key}`")


DASHBOARD_SAMPLES = [
    ("minimal", "vehicle_sil_dashboard: 2\nsections: []\n", "valid"),
    ("with YAML 1.2 directive", "%YAML 1.2\n---\nvehicle_sil_dashboard: 2\nsections: []\n", "valid"),
    (
        "options with null, safe int, string on, real 1e3",
        "vehicle_sil_dashboard: 2\n"
        "title: on\n"
        "sections:\n"
        "  - title: Engine\n"
        "    collapsed: True\n"
        "    items:\n"
        "      - variable: Engine.engine.speed\n"
        "        options:\n"
        "          null_opt: null\n"
        "          word: on\n"
        "          date_like: 2026-01-01\n"
        "          max_safe: 9007199254740991\n"
        "          scale: 1e3\n",
        "valid",
    ),
    ("missing version", "sections: []\n", "invalid"),
    ("legacy version 1", "vehicle_sil_dashboard: 1\nsections: []\n", "invalid"),
    ("float version 2.0", "vehicle_sil_dashboard: 2.0\nsections: []\n", "contract"),
    ("string version", "vehicle_sil_dashboard: '2'\nsections: []\n", "invalid"),
    ("collapsed null", "vehicle_sil_dashboard: 2\nsections:\n  - title: A\n    collapsed: null\n    items: []\n", "invalid"),
    ("collapsed on", "vehicle_sil_dashboard: 2\nsections:\n  - title: A\n    collapsed: on\n    items: []\n", "invalid"),
    ("unknown top key", "vehicle_sil_dashboard: 2\nsections: []\nextra: 1\n", "invalid"),
    (
        "unsafe JS integer in options",
        "vehicle_sil_dashboard: 2\nsections:\n  - title: A\n    items:\n      - variable: E.x\n        options: { id: 9007199254740992 }\n",
        "contract",
    ),
    (
        "duplicate key",
        "vehicle_sil_dashboard: 2\nsections:\n  - title: A\n    title: B\n    items: []\n",
        "contract",
    ),
    (
        "forbidden leading-zero integer",
        "vehicle_sil_dashboard: 2\nsections:\n  - title: A\n    items:\n      - variable: E.x\n        options: { v: 010 }\n",
        "contract",
    ),
]


class DashboardSchema(unittest.TestCase):
    maxDiff = None

    @staticmethod
    def _import_dashboard_modules():
        gui_src = str(ROOT / "gui" / "server" / "src")
        added = gui_src not in sys.path
        if added:
            sys.path.insert(0, gui_src)
        try:
            from vehicle_sil_gui import dashboard as gui_dashboard
            from vehicle_sil_gui import paths as gui_paths
            return gui_paths, gui_dashboard
        finally:
            if added and gui_src in sys.path:
                sys.path.remove(gui_src)

    def test_samples_match_schema_and_dashboard_loader(self):
        gui_paths, gui_dashboard = self._import_dashboard_modules()
        with tempfile.TemporaryDirectory(prefix="vehicle-sil-dashboard-schema-") as tmp:
            root = Path(tmp)
            (root / "simulation.yaml").write_text("vehicle_sil_simulation: 3\n", encoding="utf-8")
            cfg_root = gui_paths.ConfigRoot(root)
            cfg_file = cfg_root.resolve("simulation.yaml")
            for what, text, verdict in DASHBOARD_SAMPLES:
                with self.subTest(sample=what, verdict=verdict):
                    (root / "simulation.dashboard.yaml").write_text(text, encoding="utf-8", newline="\n")
                    res = gui_dashboard.read_dashboard(cfg_root, cfg_file, "panels/KEY/")
                    if verdict == "valid":
                        self.assertEqual(problems(DASHBOARD, load(text)), [], f"{what}: schema should accept\n{text}")
                        self.assertEqual(res.errors, [], f"{what}: read_dashboard() failed: {res.errors}")
                    elif verdict == "contract":
                        self.assertNotEqual(res.errors, [], f"{what}: read_dashboard() must refuse\n{text}")
                    else:
                        self.assertNotEqual(problems(DASHBOARD, load(text)), [], f"{what}: schema should refuse\n{text}")
                        self.assertNotEqual(res.errors, [], f"{what}: read_dashboard() must refuse\n{text}")


class CodecSchema(unittest.TestCase):
    maxDiff = None

    def test_enum_values_mutual_exclusion(self):
        base = (
            "vehicle_sil_codec: 1\n"
            "messages:\n"
            "  - name: Engine\n"
            "    pgn: 0xF004\n"
            "    length: 8\n"
            "    signals:\n"
            "      - name: mode\n"
            "        start_bit: 0\n"
            "        length: 4\n"
        )
        valid_cases = (
            ("pure enum", base + "        values: { off: 0, on: 1 }\n"),
            ("enum with special_values", base + "        values: { off: 0, on: 1 }\n        special_values: { error: 14, not_available: 15 }\n"),
            ("scaled numeric with special_values", base + "        scale: 0.5\n        offset: -40\n        min: -40\n        max: 100\n        unit: C\n        special_values: { not_available: 15 }\n"),
        )
        for label, text in valid_cases:
            with self.subTest(valid=label):
                self.assertEqual(problems(CODEC, load(text)), [], f"{label} should be accepted by codec.schema.json")

        for extra_key, extra_val in (
            ("scale", "1"),
            ("offset", "0"),
            ("min", "0"),
            ("max", "1"),
            ("unit", "state"),
            ("signed", "false"),
            ("signed", "true"),
        ):
            with self.subTest(forbidden=f"values+{extra_key}={extra_val}"):
                text = base + f"        values: {{ off: 0, on: 1 }}\n        {extra_key}: {extra_val}\n"
                self.assertNotEqual(
                    problems(CODEC, load(text)),
                    [],
                    f"values + {extra_key}: {extra_val} must be rejected by codec.schema.json",
                )


if __name__ == "__main__":
    unittest.main(verbosity=2)
