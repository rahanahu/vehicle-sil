"""Unit, integration, and security tests for optional project-level `vehicle-sil.yaml` configuration."""

from __future__ import annotations

import os
import shutil
import sys
from pathlib import Path

import pytest
from conftest import CONFIGS, REPOSITORY, Client, gui_server, is_ended, is_synced, is_variables, run_async

from vehicle_sil_gui import cli, config_save, dashboard, project, recording
from vehicle_sil_gui.contracts import RecordingResponse, ScenariosResponse
from vehicle_sil_gui.launcher import Launcher
from vehicle_sil_gui.paths import ConfigFile, ConfigRoot, PathRejected
from vehicle_sil_gui.scenarios import (
    list_scenarios,
    list_scenarios_detailed,
    relative_to_config,
    resolve_scenario,
    scenario_directories,
)
from vehicle_sil_gui.server import GuiServer, Options, route_specs

EXAMPLE = REPOSITORY / "examples" / "ecu_main"
SYMLINKS = sys.platform != "win32"


def _write_sim(path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    shutil.copy(CONFIGS / "simulation.yaml", path)


def _write_scenario(path: Path, name: str = "throttle up") -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        f"vehicle_sil_scenario: 2\nname: {name}\nsteps:\n  - at_ms: 0\n    set: {{ Engine.engine.demand: 50 }}\n",
        encoding="utf-8",
    )


# ---------------------------------------------------------------- backward compatibility (absent vehicle-sil.yaml)


def test_absent_project_config_preserves_legacy_resolution(tmp_path: Path) -> None:
    root = tmp_path / "root"
    _write_sim(root / "configs" / "a" / "sim.yaml")
    _write_scenario(root / "configs" / "a" / "scenarios" / "local.yaml", "local case")
    (root / "configs" / "a" / "sim.dashboard.yaml").write_text(
        "vehicle_sil_dashboard: 2\ntitle: Legacy\nsections: []\n", encoding="utf-8",
    )

    cfg_root = ConfigRoot(root)
    assert project.load_project(cfg_root) is None

    cfg = cfg_root.resolve("configs/a/sim.yaml")
    directory, found, files, truncated = list_scenarios(cfg_root, cfg)
    assert (directory, found, truncated) == ("configs/a/scenarios", True, False)
    assert [f["path"] for f in files] == ["configs/a/scenarios/local.yaml"]
    assert resolve_scenario(cfg_root, cfg, "configs/a/scenarios/local.yaml") == "configs/a/scenarios/local.yaml"

    assert dashboard.dashboard_path(cfg) == "configs/a/sim.dashboard.yaml"
    assert dashboard.dashboard_path(cfg, cfg_root) == "configs/a/sim.dashboard.yaml"
    dash = dashboard.read_dashboard(cfg_root, cfg, "panels/KEY/")
    assert dash.found and not dash.errors and dash.dashboard is not None and dash.dashboard["title"] == "Legacy"

    assert recording.recordings_directory(cfg_root) is None
    assert recording.resolve_recordings_dir(cfg_root) is None

    with gui_server(tmp_path, root=root) as gui:
        async def talk(c: Client) -> None:
            st, app = await c.get("api/app")
            assert st == 200 and app["initial_file"] is None
            st, sc = await c.get("api/scenarios?file=configs/a/sim.yaml")
            assert st == 200 and "directories" not in sc
            assert sc["directory"] == "configs/a/scenarios"
            ScenariosResponse.model_validate(sc)
        run_async(talk, gui)


# ---------------------------------------------------------------- valid vehicle-sil.yaml parsing & multi-directory


def test_minimal_and_partial_project_config_fall_back_for_omitted_fields(tmp_path: Path) -> None:
    root = tmp_path / "root"
    _write_sim(root / "simulation.yaml")
    _write_scenario(root / "scenarios" / "a.yaml", "default sc")
    (root / "vehicle-sil.yaml").write_text("vehicle_sil_project: 2\n", encoding="utf-8")

    cfg_root = ConfigRoot(root)
    assert project.load_project(cfg_root) == project.ProjectConfig()
    cfg = cfg_root.resolve("simulation.yaml")
    directory, found, files, _ = list_scenarios(cfg_root, cfg)
    assert (directory, found) == ("scenarios", True)
    assert [f["path"] for f in files] == ["scenarios/a.yaml"]
    assert dashboard.dashboard_path(cfg, cfg_root) == "simulation.dashboard.yaml"
    assert recording.recordings_directory(cfg_root) is None

    # String form of paths.scenarios
    (root / "vehicle-sil.yaml").write_text(
        "vehicle_sil_project: 2\npaths:\n  scenarios: shared/sc\n", encoding="utf-8",
    )
    _write_scenario(root / "shared" / "sc" / "one.yaml", "shared one")
    cfg_root = ConfigRoot(root)
    loaded = project.load_project(cfg_root)
    assert loaded is not None and loaded.scenarios == ("shared/sc",)
    directory, found, files, _ = list_scenarios(cfg_root, cfg)
    assert (directory, found) == ("shared/sc", True)
    assert [f["path"] for f in files] == ["shared/sc/one.yaml"]
    assert dashboard.dashboard_path(cfg, cfg_root) == "simulation.dashboard.yaml"


def test_multi_directory_scenarios_dedup_missing_dir_and_relative_to_config(tmp_path: Path) -> None:
    root = tmp_path / "root"
    _write_sim(root / "configs" / "a" / "simulation.yaml")
    _write_scenario(root / "scenarios" / "common" / "shared.yaml", "shared check")
    _write_scenario(root / "configs" / "a" / "scenarios" / "dedicated.yaml", "dedicated check")
    (root / "vehicle-sil.yaml").write_text(
        "vehicle_sil_project: 2\n"
        "paths:\n"
        "  scenarios:\n"
        "    - scenarios/common\n"
        "    - configs/a/scenarios\n"
        "    - scenarios/not_created_yet\n"
        "    - scenarios/common\n",
        encoding="utf-8",
    )

    cfg_root = ConfigRoot(root)
    loaded = project.load_project(cfg_root)
    assert loaded is not None
    assert loaded.scenarios == (
        "scenarios/common",
        "configs/a/scenarios",
        "scenarios/not_created_yet",
    )
    cfg = cfg_root.resolve("configs/a/simulation.yaml")
    directory, found, files, truncated = list_scenarios(cfg_root, cfg)
    assert directory == "scenarios/common, configs/a/scenarios, scenarios/not_created_yet"
    assert found is True and truncated is False
    assert [(f["path"], f["title"]) for f in files] == [
        ("scenarios/common/shared.yaml", "shared check"),
        ("configs/a/scenarios/dedicated.yaml", "dedicated check"),
    ]
    assert resolve_scenario(cfg_root, cfg, "scenarios/common/shared.yaml") == "scenarios/common/shared.yaml"
    assert resolve_scenario(cfg_root, cfg, "configs/a/scenarios/dedicated.yaml") == "configs/a/scenarios/dedicated.yaml"

    assert relative_to_config(cfg, "scenarios/common/shared.yaml") == "../../scenarios/common/shared.yaml"
    assert relative_to_config(cfg, "configs/a/scenarios/dedicated.yaml") == "scenarios/dedicated.yaml"
    assert relative_to_config(ConfigFile("simulation.yaml", root / "simulation.yaml"),
                              "scenarios/common/shared.yaml") == "scenarios/common/shared.yaml"

    # When none of the configured directories exist yet, found is False.
    (root / "vehicle-sil.yaml").write_text(
        "vehicle_sil_project: 2\npaths:\n  scenarios: [missing_one, missing_two]\n", encoding="utf-8",
    )
    directory, found, files, truncated = list_scenarios(cfg_root, cfg)
    assert (directory, found, files, truncated) == ("missing_one, missing_two", False, [], False)


def test_multi_directory_scenarios_respect_global_bounds(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from vehicle_sil_gui import scenarios as scenarios_mod

    root = tmp_path / "root"
    _write_sim(root / "simulation.yaml")
    for i in range(4):
        _write_scenario(root / "sc_a" / f"a{i}.yaml", f"A{i}")
        _write_scenario(root / "sc_b" / f"b{i}.yaml", f"B{i}")
    (root / "vehicle-sil.yaml").write_text(
        "vehicle_sil_project: 2\npaths:\n  scenarios: [sc_a, sc_b]\n", encoding="utf-8",
    )
    monkeypatch.setattr(scenarios_mod, "MAX_SCENARIOS", 5)
    cfg_root = ConfigRoot(root)
    _, found, files, truncated = list_scenarios(cfg_root, cfg_root.resolve("simulation.yaml"))
    assert found is True and truncated is True and len(files) == 5
    assert [f["path"] for f in files] == [
        "sc_a/a0.yaml", "sc_a/a1.yaml", "sc_a/a2.yaml", "sc_a/a3.yaml", "sc_b/b0.yaml",
    ]


# ---------------------------------------------------------------- full server wiring (scenarios, dashboard, recordings, simulation)


def test_server_wires_project_scenarios_dashboard_recordings_and_simulation(
    tmp_path: Path, control_env: dict,
) -> None:
    root = tmp_path / "root"
    _write_sim(root / "configs" / "a" / "simulation.yaml")
    shutil.copy(CONFIGS / "forever.yaml", root / "configs" / "a" / "forever.yaml")
    _write_scenario(root / "scenarios" / "common" / "shared.yaml", "shared throttle")
    _write_scenario(root / "configs" / "a" / "scenarios" / "local.yaml", "local check")
    _write_scenario(root / "unlisted" / "other.yaml", "not configured")
    (root / "dashboards").mkdir(parents=True)
    shutil.copytree(EXAMPLE / "panels", root / "dashboards" / "panels")
    (root / "dashboards" / "bench.dashboard.yaml").write_text(
        "vehicle_sil_dashboard: 2\n"
        "title: Project Dashboard\n"
        "panels: [panels/rpm-bar.js]\n"
        "sections: []\n",
        encoding="utf-8",
    )
    (root / "recordings").mkdir()
    (root / "vehicle-sil.yaml").write_text(
        "vehicle_sil_project: 2\n"
        "simulation: configs/a/simulation.yaml\n"
        "paths:\n"
        "  scenarios:\n"
        "    - scenarios/common\n"
        "    - configs/a/scenarios\n"
        "  dashboard: dashboards/bench.dashboard.yaml\n"
        "  recordings: recordings\n",
        encoding="utf-8",
    )

    assert recording.recordings_directory(ConfigRoot(root)) == "recordings"
    assert recording.resolve_recordings_dir(ConfigRoot(root)) == (root / "recordings").resolve()

    with gui_server(tmp_path, root=root, env=control_env) as gui:
        async def talk(c: Client) -> None:
            # 1. Default simulation from vehicle-sil.yaml populates initial_file
            st, app = await c.get("api/app")
            assert st == 200 and app["initial_file"] == "configs/a/simulation.yaml"

            # 2. Multi-directory scenarios listing + check + run across both shared and dedicated dirs
            st, sc = await c.get("api/scenarios?file=configs/a/simulation.yaml")
            assert st == 200 and sc["found"] is True
            assert sc["directory"] == "scenarios/common, configs/a/scenarios"
            assert sc["directories"] == ["scenarios/common", "configs/a/scenarios"]
            assert [f["path"] for f in sc["scenarios"]] == [
                "scenarios/common/shared.yaml",
                "configs/a/scenarios/local.yaml",
            ]
            ScenariosResponse.model_validate(sc)

            for sc_path in ("scenarios/common/shared.yaml", "configs/a/scenarios/local.yaml"):
                st, chk = await c.post("api/check", {"file": "configs/a/simulation.yaml", "scenario": sc_path})
                assert st == 200 and chk["scenario"] == sc_path and chk["check"]["result"] == "passed", (sc_path, chk)

            st, bad_sc = await c.post("api/check", {
                "file": "configs/a/simulation.yaml", "scenario": "unlisted/other.yaml",
            })
            assert (st, bad_sc["error"]["code"]) == (400, "scenario-not-listed")

            # Run using shared scenario outside config's directory
            ws = await c.ws()
            await ws.until(is_synced)
            st, started = await c.post("api/run", {
                "file": "configs/a/simulation.yaml", "scenario": "scenarios/common/shared.yaml",
            })
            assert st == 200 and started["run_id"], started
            got = await ws.until(is_ended)
            assert got[-1]["session"]["scenario"]["file"] == "scenarios/common/shared.yaml"
            assert got[-1]["session"]["scenario"]["status"] == "passed"

            # 3. Configured dashboard + its sibling panel module
            st, dash = await c.get("api/dashboard?file=configs/a/simulation.yaml")
            assert st == 200 and dash["found"] is True and not dash["errors"], dash
            assert dash["path"] == "dashboards/bench.dashboard.yaml"
            assert dash["dashboard"]["title"] == "Project Dashboard"
            panel_url = dash["dashboard"]["panels"][0]["url"]
            assert panel_url.endswith("/dashboards/panels/rpm-bar.js")
            async with c.http.get(f"{gui.base}/{panel_url}") as resp:
                assert resp.status == 200
                assert await resp.read() == (root / "dashboards" / "panels" / "rpm-bar.js").read_bytes()

            # 4. Configured recordings directory exposed on GET api/recording
            st, run2 = await c.post("api/run", {"file": "configs/a/forever.yaml", "start_paused": True})
            assert st == 200, run2
            await ws.until(is_variables("ready"))
            st, rec = await c.get("api/recording")
            assert st == 200 and rec["recording"]["directory"] == "recordings", rec
            RecordingResponse.model_validate(rec)
            await c.post("api/stop-session", {"run_id": run2["run_id"], "instance": run2["instance"], "force": False})
            await ws.until(is_ended)
            await ws.close()

        run_async(talk, gui)


def test_cli_config_argument_takes_precedence_over_project_simulation(tmp_path: Path) -> None:
    root = tmp_path / "root"
    _write_sim(root / "default.yaml")
    _write_sim(root / "explicit.yaml")
    (root / "vehicle-sil.yaml").write_text(
        "vehicle_sil_project: 2\nsimulation: default.yaml\n", encoding="utf-8",
    )

    with gui_server(tmp_path, root=root, args=(str(root / "explicit.yaml"),)) as gui:
        async def talk(c: Client) -> None:
            st, app = await c.get("api/app")
            assert st == 200 and app["initial_file"] == "explicit.yaml"
        run_async(talk, gui)

    # Direct GuiServer options also respect explicit initial_file over vehicle-sil.yaml
    srv_default = GuiServer(Options(root=root, launcher=Launcher(tmp_path / "vehicle_sil_launch"), port=0, token="t"))
    assert srv_default.runs._initial_file == "default.yaml"
    srv_explicit = GuiServer(Options(
        root=root, launcher=Launcher(tmp_path / "vehicle_sil_launch"), port=0, token="t",
        initial_file="explicit.yaml",
    ))
    assert srv_explicit.runs._initial_file == "explicit.yaml"


def test_cli_rejects_missing_project_simulation_and_malformed_project_file(
    tmp_path: Path, capsys: pytest.CaptureFixture[str],
) -> None:
    root_missing = tmp_path / "missing_sim"
    root_missing.mkdir()
    (root_missing / "vehicle-sil.yaml").write_text(
        "vehicle_sil_project: 2\nsimulation: does_not_exist.yaml\n", encoding="utf-8",
    )
    rc = cli.main(["--root", str(root_missing), "--no-browser"])
    assert rc == cli.EXIT_USAGE == 2
    assert "does_not_exist.yaml" in capsys.readouterr().err

    root_bad = tmp_path / "bad_project"
    root_bad.mkdir()
    (root_bad / "vehicle-sil.yaml").write_text("vehicle_sil_project: 99\n", encoding="utf-8")
    rc = cli.main(["--root", str(root_bad), "--no-browser"])
    assert rc == cli.EXIT_USAGE == 2
    assert "vehicle-sil.yaml" in capsys.readouterr().err
    with pytest.raises(project.ProjectConfigError):
        GuiServer(Options(root=root_bad, launcher=Launcher(tmp_path / "vehicle_sil_launch"), port=0, token="t"))


def test_config_save_protects_project_file_dashboard_and_scenario_dirs(tmp_path: Path) -> None:
    root = tmp_path / "root"
    _write_sim(root / "simulation.yaml")
    (root / "custom_sc").mkdir()
    (root / "dashboards").mkdir()
    (root / "vehicle-sil.yaml").write_text(
        "vehicle_sil_project: 2\n"
        "paths:\n"
        "  scenarios: [custom_sc]\n"
        "  dashboard: dashboards/main.yaml\n",
        encoding="utf-8",
    )
    cfg_root = ConfigRoot(root)
    for forbidden in ("vehicle-sil.yaml", "dashboards/main.yaml", "custom_sc/evil.yaml"):
        parts = cfg_root.parts(forbidden)
        with pytest.raises(PathRejected) as exc:
            config_save.check_place(cfg_root, parts, root / Path(*parts))
        assert exc.value.code == "not-a-configuration", forbidden


# ---------------------------------------------------------------- malformed YAML & bounds rejection


@pytest.mark.parametrize("text, expected_words", [
    ("", "is empty"),
    ("- a\n- b\n", "must be a mapping"),
    ("paths:\n  scenarios: [a]\n", "has no vehicle_sil_project"),
    ("vehicle_sil_project: 1\n", "vehicle_sil_control migrate-check"),
    ("vehicle_sil_project: 3\n", "reads format 2"),
    ("vehicle_sil_project: 0\n", "reads format 2"),
    ("vehicle_sil_project: 2.0\n", "must be integer 2"),
    ("vehicle_sil_project: 1.0\n", "must be integer 2"),
    ("vehicle_sil_project: true\n", "must be integer 2"),
    ("vehicle_sil_project: '2'\n", "must be integer 2"),
    ("vehicle_sil_project: 2\nextra: true\n", "unknown key 'extra'"),
    ("vehicle_sil_project: 2\nvehicle_sil_project: 2\n", "duplicate key 'vehicle_sil_project'"),
    ("vehicle_sil_project: 2\n\"paths\": {}\npaths: {}\n", "duplicate key 'paths'"),
    ("vehicle_sil_project: 2\n123: bad\n", "mapping key must be a string"),
    ("vehicle_sil_project: 2\npaths: []\n", "must be a mapping"),
    ("vehicle_sil_project: 2\npaths:\n  unknown: x\n", "unknown key 'unknown'"),
    ("vehicle_sil_project: 2\npaths:\n  scenarios: a\n  scenarios: b\n", "duplicate key 'scenarios'"),
    ("vehicle_sil_project: 2\npaths:\n  scenarios: []\n", "non-empty list"),
    ("vehicle_sil_project: 2\npaths:\n  scenarios: ''\n", "non-empty string"),
    ("vehicle_sil_project: 2\npaths:\n  scenarios: '   '\n", "non-empty string"),
    ("vehicle_sil_project: 2\npaths:\n  scenarios: [123]\n", "non-empty string"),
    ("vehicle_sil_project: 2\npaths:\n  scenarios: {a: b}\n", "directory path string or a list"),
    ("vehicle_sil_project: 2\npaths:\n  scenarios: null\n", "directory path string or a list"),
    ("vehicle_sil_project: 2\npaths:\n  dashboard: 42\n", "non-empty string"),
    ("vehicle_sil_project: 2\npaths:\n  recordings: true\n", "non-empty string"),
    ("vehicle_sil_project: 2\npaths:\n  recordings: null\n", "non-empty string"),
    ("vehicle_sil_project: 2\npaths:\n  recordings: 010\n", "yaml-number-spelling"),
    ("vehicle_sil_project: 2\npaths:\n  recordings: 0b1010\n", "yaml-number-spelling"),
    ("vehicle_sil_project: 2\npaths:\n  recordings: 1_000\n", "yaml-number-spelling"),
    ("vehicle_sil_project: 2\nsimulation: []\n", "non-empty string"),
    ("vehicle_sil_project: 2\npaths: [\n", "yaml-syntax"),
    ("vehicle_sil_project: 2\n---\nvehicle_sil_project: 2\n", "second document"),
    ("%YAML 1.1\n---\nvehicle_sil_project: 2\n", "yaml-version"),
    ("vehicle_sil_project: 2\nsimulation: !!python/object:os.system x\n", "explicit YAML tag"),
    ("vehicle_sil_project: 2\nsimulation: !!str sim.yaml\n", "explicit YAML tag"),
    ("vehicle_sil_project: 2\npaths:\n  <<: { recordings: rec }\n", "reserved"),
    ("vehicle_sil_project: 2\n\tpaths: {}\n", "raw tab"),
    ("vehicle_sil_project: 2\npaths:\n  dashboard: notes.txt\n", "not a .yaml or .yml"),
    ("vehicle_sil_project: 2\nsimulation: notes.txt\n", "not a .yaml or .yml"),
    ("vehicle_sil_project: 2\nsimulation: vehicle-sil.yaml\n", "cannot name vehicle-sil.yaml"),
    ("vehicle_sil_project: 2\npaths:\n  dashboard: vehicle-sil.yaml\n", "cannot name vehicle-sil.yaml"),
])
def test_malformed_project_yaml_is_rejected(tmp_path: Path, text: str, expected_words: str) -> None:
    root = tmp_path / "root"
    root.mkdir()
    (root / "vehicle-sil.yaml").write_text(text, encoding="utf-8")
    with pytest.raises(project.ProjectConfigError) as exc:
        project.load_project(ConfigRoot(root))
    assert expected_words in str(exc.value), (text, str(exc.value))


def test_project_yaml_12_core_strings_and_unicode_column(tmp_path: Path) -> None:
    root = tmp_path / "root"
    root.mkdir()
    cfg_root = ConfigRoot(root)

    # YAML 1.2 Core: on/off/yes/no are plain strings; %YAML 1.2 directive matches no directive
    doc = (
        "%YAML 1.2\n"
        "---\n"
        "vehicle_sil_project: 2\n"
        "paths:\n"
        "  scenarios: [on, off, yes, no]\n"
        "  recordings: on\n"
    )
    (root / "vehicle-sil.yaml").write_text(doc, encoding="utf-8")
    loaded = project.load_project(cfg_root)
    assert loaded == project.ProjectConfig(scenarios=("on", "off", "yes", "no"), recordings="on")

    (root / "vehicle-sil.yaml").write_text(doc.removeprefix("%YAML 1.2\n---\n"), encoding="utf-8")
    assert project.load_project(cfg_root) == loaded

    # 1-based Unicode scalar column on a line containing CJK + emoji
    (root / "vehicle-sil.yaml").write_text(
        "vehicle_sil_project: 2\n"
        "paths: { 漢字🚀: ok }\n",
        encoding="utf-8",
    )
    with pytest.raises(project.ProjectConfigError) as exc:
        project.load_project(cfg_root)
    # "paths: { " is 9 chars -> key starts at column 10
    assert (exc.value.line, exc.value.column) == (2, 10)
    assert "unknown key '漢字🚀'" in str(exc.value)

    (root / "vehicle-sil.yaml").write_text(
        "vehicle_sil_project: 2\n"
        "paths: { recordings: \"漢字🚀\", scenarios: 010 }\n",
        encoding="utf-8",
    )
    with pytest.raises(project.ProjectConfigError) as exc2:
        project.load_project(cfg_root)
    # 'paths: { recordings: "漢字🚀", scenarios: ' is 39 Unicode scalars -> 010 starts at column 40
    assert (exc2.value.line, exc2.value.column) == (2, 40)
    assert "yaml-number-spelling" in str(exc2.value)


def test_project_yaml_bounds_and_encoding_are_enforced(tmp_path: Path) -> None:
    root = tmp_path / "root"
    root.mkdir()
    cfg_root = ConfigRoot(root)

    # YAML anchor/alias bomb
    bomb = (
        "vehicle_sil_project: 2\n"
        "a: &a [x, x]\n"
        "b: [*a, *a]\n"
    )
    (root / "vehicle-sil.yaml").write_text(bomb, encoding="utf-8")
    with pytest.raises(project.ProjectConfigError, match="anchor"):
        project.load_project(cfg_root)

    # Nesting depth
    (root / "vehicle-sil.yaml").write_text(
        "vehicle_sil_project: 2\npaths: " + "[" * 20 + "]" * 20 + "\n", encoding="utf-8",
    )
    with pytest.raises(project.ProjectConfigError, match="maximum depth"):
        project.load_project(cfg_root)

    # Node count
    (root / "vehicle-sil.yaml").write_text(
        "vehicle_sil_project: 2\npaths:\n  scenarios: [" + ", ".join(f"d{i}" for i in range(1200)) + "]\n",
        encoding="utf-8",
    )
    with pytest.raises(project.ProjectConfigError, match="maximum of 1000 nodes"):
        project.load_project(cfg_root)

    # Too many scenario dirs (> MAX_SCENARIO_DIRS)
    (root / "vehicle-sil.yaml").write_text(
        "vehicle_sil_project: 2\npaths:\n  scenarios: ["
        + ", ".join(f"d{i}" for i in range(project.MAX_SCENARIO_DIRS + 1)) + "]\n",
        encoding="utf-8",
    )
    with pytest.raises(project.ProjectConfigError, match=f"at most {project.MAX_SCENARIO_DIRS}"):
        project.load_project(cfg_root)

    # Oversized scalar (> MAX_TEXT)
    (root / "vehicle-sil.yaml").write_text(
        "vehicle_sil_project: 2\nsimulation: " + "a" * (project.MAX_TEXT + 10) + ".yaml\n",
        encoding="utf-8",
    )
    with pytest.raises(project.ProjectConfigError, match="maximum length of 1024"):
        project.load_project(cfg_root)

    # Oversized file (> MAX_FILE_BYTES)
    (root / "vehicle-sil.yaml").write_bytes(
        b"vehicle_sil_project: 2\n# " + b"x" * project.MAX_FILE_BYTES + b"\n",
    )
    with pytest.raises(project.ProjectConfigError, match="larger than"):
        project.load_project(cfg_root)

    # Non-UTF-8 and NUL bytes
    (root / "vehicle-sil.yaml").write_bytes(b"vehicle_sil_project: 2\n# \xff\n")
    with pytest.raises(project.ProjectConfigError, match="not UTF-8"):
        project.load_project(cfg_root)

    (root / "vehicle-sil.yaml").write_bytes(b"vehicle_sil_project: 2\n# \x00\n")
    with pytest.raises(project.ProjectConfigError, match="NUL"):
        project.load_project(cfg_root)

    # vehicle-sil.yaml as a directory
    (root / "vehicle-sil.yaml").unlink()
    (root / "vehicle-sil.yaml").mkdir()
    with pytest.raises(project.ProjectConfigError, match="not a regular file"):
        project.load_project(cfg_root)


# ---------------------------------------------------------------- security: --root and symlink escapes


@pytest.mark.parametrize("bad_path", [
    "../outside",
    "a/../../outside",
    "a/../b",
    "./scenarios",
    "scenarios/.",
    "scenarios//a",
    "scenarios/",
    "/etc/passwd",
    "C:/scenarios",
    "C:\\scenarios",
    "scenarios:stream",
    "scenarios\\common",
    ".hidden/scenarios",
    "scenarios/.hidden",
])
def test_path_escapes_rejected_for_every_project_field(tmp_path: Path, bad_path: str) -> None:
    root = tmp_path / "root"
    root.mkdir()
    cfg_root = ConfigRoot(root)
    yaml_path = bad_path if bad_path.endswith(".yaml") else f"{bad_path}.yaml"
    cases = [
        f"vehicle_sil_project: 2\npaths:\n  scenarios: {bad_path!r}\n",
        f"vehicle_sil_project: 2\npaths:\n  scenarios: ['valid_dir', {bad_path!r}]\n",
        f"vehicle_sil_project: 2\npaths:\n  recordings: {bad_path!r}\n",
        f"vehicle_sil_project: 2\npaths:\n  dashboard: {yaml_path!r}\n",
        f"vehicle_sil_project: 2\nsimulation: {yaml_path!r}\n",
    ]
    for content in cases:
        (root / "vehicle-sil.yaml").write_text(content, encoding="utf-8")
        with pytest.raises(project.ProjectConfigError):
            project.load_project(cfg_root)


@pytest.mark.skipif(not SYMLINKS, reason="symbolic links")
def test_symlinks_escaping_root_or_in_directory_chains_are_rejected(tmp_path: Path) -> None:
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.yaml").write_text("vehicle_sil_project: 2\n", encoding="utf-8")
    (outside / "dash.yaml").write_text("vehicle_sil_dashboard: 2\nsections: []\n", encoding="utf-8")
    (outside / "sim.yaml").write_text("vehicle_sil_simulation: 3\n", encoding="utf-8")
    (outside / "sc").mkdir()
    _write_scenario(outside / "sc" / "evil.yaml", "outside")

    # 1. vehicle-sil.yaml itself is a symlink escaping root, dangling, hidden, or non-YAML
    root1 = tmp_path / "r1"
    root1.mkdir()
    cfg_root1 = ConfigRoot(root1)
    os.symlink(outside / "secret.yaml", root1 / "vehicle-sil.yaml")
    with pytest.raises(project.ProjectConfigError) as exc:
        project.load_project(cfg_root1)
    assert exc.value.code == "outside-root"

    (root1 / "vehicle-sil.yaml").unlink()
    os.symlink(outside / "does_not_exist.yaml", root1 / "vehicle-sil.yaml")
    with pytest.raises(project.ProjectConfigError) as exc:
        project.load_project(cfg_root1)
    assert exc.value.code == "outside-root"

    (root1 / "vehicle-sil.yaml").unlink()
    (root1 / ".hidden.yaml").write_text("vehicle_sil_project: 2\n", encoding="utf-8")
    os.symlink(root1 / ".hidden.yaml", root1 / "vehicle-sil.yaml")
    with pytest.raises(project.ProjectConfigError) as exc:
        project.load_project(cfg_root1)
    assert exc.value.code == "not-a-configuration"

    # 2. paths.scenarios: symlink escaping root, symlink inside root, and symlink ancestor (even if leaf missing)
    root2 = tmp_path / "r2"
    (root2 / "real_sc").mkdir(parents=True)
    _write_scenario(root2 / "real_sc" / "ok.yaml", "ok")
    os.symlink(outside / "sc", root2 / "esc_sc")
    os.symlink(root2 / "real_sc", root2 / "in_link_sc")
    os.symlink(root2 / "real_sc", root2 / "in_parent")
    os.symlink(outside, root2 / "out_parent")
    cfg_root2 = ConfigRoot(root2)

    for sc_dir in ("esc_sc", "in_link_sc", "in_parent/sub", "out_parent/sc", "out_parent/missing"):
        (root2 / "vehicle-sil.yaml").write_text(
            f"vehicle_sil_project: 2\npaths:\n  scenarios: [{sc_dir!r}]\n", encoding="utf-8",
        )
        with pytest.raises(project.ProjectConfigError) as exc:
            project.load_project(cfg_root2)
        assert exc.value.code == "outside-root", sc_dir

    # 3. paths.recordings: symlink escaping root or inside root rejected
    for rec_dir in ("esc_sc", "in_link_sc", "in_parent/rec", "out_parent/rec"):
        (root2 / "vehicle-sil.yaml").write_text(
            f"vehicle_sil_project: 2\npaths:\n  recordings: {rec_dir!r}\n", encoding="utf-8",
        )
        with pytest.raises(project.ProjectConfigError) as exc:
            project.load_project(cfg_root2)
        assert exc.value.code == "outside-root", rec_dir

    # 4. paths.dashboard and simulation: symlink escaping root, dangling, or root-loop to vehicle-sil.yaml
    os.symlink(outside / "dash.yaml", root2 / "esc_dash.yaml")
    os.symlink(outside / "sim.yaml", root2 / "esc_sim.yaml")
    os.symlink(outside / "missing.yaml", root2 / "dangling.yaml")
    os.symlink(root2, root2 / "loop_root")
    for field, target in (
        ("paths:\n  dashboard", "esc_dash.yaml"),
        ("paths:\n  dashboard", "out_parent/dash.yaml"),
        ("paths:\n  dashboard", "dangling.yaml"),
        ("paths:\n  dashboard", "loop_root/vehicle-sil.yaml"),
        ("simulation", "esc_sim.yaml"),
        ("simulation", "out_parent/sim.yaml"),
        ("simulation", "dangling.yaml"),
        ("simulation", "loop_root/vehicle-sil.yaml"),
    ):
        (root2 / "vehicle-sil.yaml").write_text(
            f"vehicle_sil_project: 2\n{field}: {target}\n", encoding="utf-8",
        )
        with pytest.raises(project.ProjectConfigError):
            project.load_project(cfg_root2)

    # 5. Symlink scenario file inside a valid configured scenario directory is skipped and rejected
    root3 = tmp_path / "r3"
    _write_sim(root3 / "simulation.yaml")
    (root3 / "sc_common").mkdir()
    _write_scenario(root3 / "sc_common" / "good.yaml", "good")
    os.symlink(outside / "sc" / "evil.yaml", root3 / "sc_common" / "link.yaml")
    (root3 / "vehicle-sil.yaml").write_text(
        "vehicle_sil_project: 2\npaths:\n  scenarios: [sc_common]\n", encoding="utf-8",
    )
    cfg_root = ConfigRoot(root3)
    cfg = cfg_root.resolve("simulation.yaml")
    _, found, files, _ = list_scenarios(cfg_root, cfg)
    assert found is True and [f["path"] for f in files] == ["sc_common/good.yaml"]
    with pytest.raises(PathRejected) as exc:
        resolve_scenario(cfg_root, cfg, "sc_common/link.yaml")
    assert exc.value.code == "scenario-not-listed"


@pytest.mark.skipif(not SYMLINKS, reason="symbolic links")
def test_runtime_tampering_of_project_file_is_rejected_over_http(tmp_path: Path) -> None:
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.yaml").write_text("vehicle_sil_project: 2\n", encoding="utf-8")

    root = tmp_path / "root"
    _write_sim(root / "simulation.yaml")
    _write_scenario(root / "sc" / "a.yaml", "ok")
    (root / "vehicle-sil.yaml").write_text(
        "vehicle_sil_project: 2\npaths:\n  scenarios: [sc]\n", encoding="utf-8",
    )

    with gui_server(tmp_path, root=root) as gui:
        async def talk(c: Client) -> None:
            st, body = await c.get("api/scenarios?file=simulation.yaml")
            assert st == 200 and [f["path"] for f in body["scenarios"]] == ["sc/a.yaml"]

            # Tamper: overwrite with escaping path
            (root / "vehicle-sil.yaml").write_text(
                "vehicle_sil_project: 2\npaths:\n  scenarios: ['../outside']\n", encoding="utf-8",
            )
            for ep in ("api/scenarios?file=simulation.yaml", "api/dashboard?file=simulation.yaml", "api/recording"):
                st, err = await c.get(ep)
                assert (st, err["error"]["code"]) == (400, "outside-root"), (ep, st, err)
            st, err = await c.post("api/check", {"file": "simulation.yaml", "scenario": "sc/a.yaml"})
            assert (st, err["error"]["code"]) == (400, "outside-root"), err

            # Tamper: replace vehicle-sil.yaml with symlink escaping root
            (root / "vehicle-sil.yaml").unlink()
            os.symlink(outside / "secret.yaml", root / "vehicle-sil.yaml")
            st, err = await c.get("api/scenarios?file=simulation.yaml")
            assert (st, err["error"]["code"]) == (400, "outside-root"), err

            # Tamper: non-UTF-8 vehicle-sil.yaml returns 422 config-unreadable on all three routes
            (root / "vehicle-sil.yaml").unlink()
            (root / "vehicle-sil.yaml").write_bytes(b"vehicle_sil_project: 2\n# \xff\n")
            for ep in ("api/scenarios?file=simulation.yaml", "api/dashboard?file=simulation.yaml", "api/recording"):
                st, err = await c.get(ep)
                assert (st, err["error"]["code"]) == (422, "config-unreadable"), (ep, st, err)
        run_async(talk, gui)


def test_project_simulation_must_be_a_simulation_configuration(
    tmp_path: Path, capsys: pytest.CaptureFixture[str],
) -> None:
    root = tmp_path / "root"
    root.mkdir()
    (root / "not_a_sim.yaml").write_text("vehicle_sil_dashboard: 2\nsections: []\n", encoding="utf-8")
    (root / "vehicle-sil.yaml").write_text(
        "vehicle_sil_project: 2\nsimulation: not_a_sim.yaml\n", encoding="utf-8",
    )

    rc = cli.main(["--root", str(root), "--no-browser"])
    assert rc == cli.EXIT_USAGE == 2
    err = capsys.readouterr().err
    assert "not_a_sim.yaml" in err and "not a simulation configuration" in err

    with pytest.raises(PathRejected) as exc:
        GuiServer(Options(root=root, launcher=Launcher(tmp_path / "vehicle_sil_launch"), port=0, token="t"))
    assert exc.value.code == "not-a-configuration"


def test_route_specs_document_project_error_statuses() -> None:
    by_path = {spec.path: set(spec.error_statuses) for spec in route_specs()}
    assert {400, 422} <= by_path["/api/recording"]
    assert 422 in by_path["/api/dashboard"]
    assert 422 in by_path["/api/scenarios"]


@pytest.mark.skipif(not SYMLINKS, reason="symbolic links")
def test_symlinked_config_parent_blocks_scenario_escape_and_misdirection(tmp_path: Path) -> None:
    root = tmp_path / "root"
    _write_sim(root / "simulation.yaml")
    _write_sim(root / "configs" / "real" / "simulation.yaml")
    _write_scenario(root / "scenarios" / "common" / "shared.yaml", "shared ok")

    # 1. Escape setup: depth-3 symlink a/b/link_up -> root (naive ../../../ would escape above --root)
    (root / "a" / "b").mkdir(parents=True)
    os.symlink(root, root / "a" / "b" / "link_up")
    _write_scenario(tmp_path / "scenarios" / "common" / "shared.yaml", "outside trap")

    # 2. In-root misdirection setup: depth-1 symlink shallow_link -> unlisted_base/sub
    #    (naive ../scenarios/common/shared.yaml would land in unlisted_base/scenarios/common/shared.yaml)
    _write_sim(root / "unlisted_base" / "sub" / "simulation.yaml")
    _write_scenario(root / "unlisted_base" / "scenarios" / "common" / "shared.yaml", "unlisted trap")
    os.symlink(root / "unlisted_base" / "sub", root / "shallow_link")

    (root / "vehicle-sil.yaml").write_text(
        "vehicle_sil_project: 2\npaths:\n  scenarios: [scenarios/common]\n", encoding="utf-8",
    )

    cfg_root = ConfigRoot(root)
    real_cfg = cfg_root.resolve("configs/real/simulation.yaml")
    assert scenario_directories(cfg_root, real_cfg) == (("scenarios/common",), True)
    assert relative_to_config(real_cfg, "scenarios/common/shared.yaml", cfg_root) == "../../scenarios/common/shared.yaml"

    for linked_rel in ("a/b/link_up/simulation.yaml", "shallow_link/simulation.yaml"):
        linked_cfg = cfg_root.resolve(linked_rel)
        assert scenario_directories(cfg_root, linked_cfg) == ((), True), linked_rel
        display, dirs, from_proj, found, files, truncated = list_scenarios_detailed(cfg_root, linked_cfg)
        assert (display, dirs, from_proj, found, files, truncated) == (
            "scenarios/common", ("scenarios/common",), True, False, [], False,
        ), linked_rel
        with pytest.raises(PathRejected) as exc:
            resolve_scenario(cfg_root, linked_cfg, "scenarios/common/shared.yaml")
        assert exc.value.code == "scenario-not-listed" and "symbolic link" in str(exc.value), linked_rel
        with pytest.raises(PathRejected) as exc_rel:
            relative_to_config(linked_cfg, "scenarios/common/shared.yaml", cfg_root)
        assert exc_rel.value.code == "outside-root", linked_rel

    with gui_server(tmp_path, root=root) as gui:
        async def talk(c: Client) -> None:
            for linked_rel in ("a/b/link_up/simulation.yaml", "shallow_link/simulation.yaml"):
                st, sc = await c.get(f"api/scenarios?file={linked_rel}")
                assert st == 200 and sc["found"] is False and sc["scenarios"] == [], (linked_rel, sc)
                ScenariosResponse.model_validate(sc)
                for ep in ("api/check", "api/run"):
                    st_e, err = await c.post(ep, {"file": linked_rel, "scenario": "scenarios/common/shared.yaml"})
                    assert (st_e, err["error"]["code"]) == (400, "scenario-not-listed"), (ep, linked_rel, st_e, err)
        run_async(talk, gui)


@pytest.mark.skipif(not SYMLINKS, reason="symbolic links")
def test_config_save_blocks_symlink_bypasses_for_project_and_dashboard(tmp_path: Path) -> None:
    root = tmp_path / "root"
    root.mkdir()
    _write_sim(root / "simulation.yaml")

    # Backing file for symlinked vehicle-sil.yaml (includes marker comment so ConfigRoot.configuration() would read it)
    real_project = root / "real_project.yaml"
    real_project_text = (
        "# vehicle_sil_simulation: 3\n"
        "vehicle_sil_project: 2\n"
        "paths:\n"
        "  dashboard: dash_link.yaml\n"
    )
    real_project.write_text(real_project_text, encoding="utf-8")
    os.symlink(real_project, root / "vehicle-sil.yaml")
    os.symlink(real_project, root / "alias_project.yaml")

    # Existing symlinked dashboard target (does not end in .dashboard.yaml, has marker comment)
    real_dash = root / "real_dash.yaml"
    real_dash_text = "# vehicle_sil_simulation: 3\nvehicle_sil_dashboard: 2\nsections: []\n"
    real_dash.write_text(real_dash_text, encoding="utf-8")
    os.symlink(real_dash, root / "dash_link.yaml")
    os.symlink(real_dash, root / "alias_dash.yaml")

    cfg_root = ConfigRoot(root)
    for target_name in ("real_project.yaml", "alias_project.yaml", "real_dash.yaml", "alias_dash.yaml"):
        with pytest.raises(PathRejected) as exc:
            config_save.existing_file(cfg_root, target_name)
        assert exc.value.code == "not-a-configuration", target_name

    # HTTP POST /api/config cannot overwrite real_project.yaml or real_dash.yaml even with --allow-command-changes
    text_launcher = Path(__file__).resolve().parent / "text_launcher.py"
    with gui_server(tmp_path, root=root, launcher=text_launcher, args=("--allow-command-changes",)) as gui:
        async def talk_existing(c: Client) -> None:
            for target_name, orig_text in (
                ("real_project.yaml", real_project_text),
                ("alias_project.yaml", real_project_text),
                ("real_dash.yaml", real_dash_text),
                ("alias_dash.yaml", real_dash_text),
            ):
                stamp = config_save.stamp_of(orig_text.encode("utf-8"))
                st, err = await c.post("api/config", {
                    "file": target_name,
                    "text": "vehicle_sil_simulation: 3\nparticipants: []\n",
                    "stamp": stamp,
                })
                assert (st, err["error"]["code"]) == (400, "not-a-configuration"), (target_name, st, err)
            assert real_project.read_text(encoding="utf-8") == real_project_text
            assert real_dash.read_text(encoding="utf-8") == real_dash_text
        run_async(talk_existing, gui)

    # Not-yet-created paths.dashboard under a symlinked parent directory: POST /api/config creation is blocked
    (root / "real_dash_dir").mkdir()
    os.symlink(root / "real_dash_dir", root / "linked_dash_dir")
    real_project.write_text(
        "# vehicle_sil_simulation: 3\n"
        "vehicle_sil_project: 2\n"
        "paths:\n"
        "  dashboard: linked_dash_dir/future_dash.yaml\n",
        encoding="utf-8",
    )
    with pytest.raises(PathRejected) as exc_new:
        config_save.new_file(cfg_root, "real_dash_dir/future_dash.yaml")
    assert exc_new.value.code == "not-a-configuration"

    create_dir = tmp_path / "create"
    create_dir.mkdir()
    with gui_server(create_dir, root=root, launcher=text_launcher, args=("--allow-command-changes",)) as gui:
        async def talk_create(c: Client) -> None:
            st, err = await c.post("api/config", {
                "file": "real_dash_dir/future_dash.yaml",
                "text": "vehicle_sil_simulation: 3\nparticipants: []\n",
                "stamp": None,
            })
            assert (st, err["error"]["code"]) == (400, "not-a-configuration"), (st, err)
            assert not (root / "real_dash_dir" / "future_dash.yaml").exists()
        run_async(talk_create, gui)
