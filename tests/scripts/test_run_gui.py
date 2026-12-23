# SPDX-License-Identifier: MIT
"""Tests of scripts/run-gui.py: which launcher it takes, what it says for each thing that is missing, and
the command it runs. Nothing is built or started: a made-up repository in a temporary directory.

    python tests/scripts/test_run_gui.py      (exit code 0 when every test passes)
"""

from __future__ import annotations

import argparse
import contextlib
import importlib.util
import io
import os
import shlex
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCRIPT = ROOT / "scripts" / "run-gui.py"
spec = importlib.util.spec_from_file_location("run_gui", SCRIPT)
run_gui = importlib.util.module_from_spec(spec)
spec.loader.exec_module(run_gui)
NAME = run_gui.LAUNCHER
ALL = list(run_gui.REQUIRED_FEATURES)
GOOD_VERSION = {"vehicle_sil_launch": 1, "vehicle_sil": run_gui.GUI_VERSION, "features": ALL}
failures: list[str] = []


def ver(features: list[str] | None = None, *, product: str | None = run_gui.GUI_VERSION, schema: object = 1) -> dict:
    return {
        "vehicle_sil_launch": schema,
        "vehicle_sil": product,
        "features": ALL if features is None else list(features),
    }


def check(condition: bool, what: str) -> None:
    if not condition:
        failures.append(what)
        print(f"FAILED: {what}")


def touch(path: Path, age_s: int = 0) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("", encoding="utf-8")
    if age_s:
        old = path.stat().st_mtime - age_s
        os.utime(path, (old, old))
    return path


def build(root: Path, preset: str, example: bool = True, age_s: int = 0) -> Path:
    """A build directory as CMake leaves it: the launcher and, with `example`, the example next to it."""
    launcher = touch(root / "build" / preset / "tools" / "launch" / NAME, age_s)
    if example:
        suffix = launcher.suffix
        directory = root / "build" / preset / "examples" / "ecu_main"
        touch(directory / "simulation.live.yaml")
        touch(directory / "engine" / f"vehicle_sil_engine_ecu{suffix}")
        touch(directory / "dashboard" / f"vehicle_sil_dashboard_ecu{suffix}")
    return launcher


def web(root: Path) -> None:
    touch(root / "gui" / "web" / "dist" / "browser" / "index.html")
    touch(root / "build" / "gui-timeline" / "vehicle-sil-timeline.js")
    client_dir = root / "build" / "gui-client"
    for name in ("vehicle-sil-gui-client.mjs", "vehicle-sil-gui-elements.mjs", "vehicle-sil-gui-panel.mjs"):
        touch(client_dir / name)
    chunk_rel = "chunks/chunk-AbCdEf12.mjs"
    touch(client_dir / chunk_rel)
    (client_dir / "vsil-manifest.json").write_text(f'{{"chunks": ["{chunk_rel}"]}}\n', encoding="utf-8")


def probe(versions: dict[str, dict | tuple[dict | None, str | None] | None]):
    return lambda launcher: versions.get(launcher.parts[-4])


def arguments(*argv: str) -> argparse.Namespace:
    return run_gui.parse(list(argv))


def planned(root: Path, versions: dict[str, dict | tuple[dict | None, str | None] | None], *argv: str, uv=lambda: "/bin/uv", cwd: Path | None = None,
            windows: bool = False, kind: type | None = None):
    """(command, notes, path) or the text of what is missing. `kind`: the exception that text must come as."""
    try:
        return run_gui.plan(arguments(*argv), root, probe(versions), uv, cwd or root, windows)
    except (run_gui.Missing, run_gui.Usage) as e:
        if kind is not None:
            check(type(e) is kind, f"{' '.join(argv)}: {kind.__name__}, not {type(e).__name__} ({e})")
        return str(e)


def test_takes_the_newest_launcher_with_the_control_server(root: Path) -> None:
    web(root)
    build(root, "linux-gcc-debug")  # the newest, but without the Control Server
    build(root, "old-control", age_s=200)
    wanted = build(root, "linux-gcc-control", age_s=100)
    build(root, "broken", age_s=50)
    versions = {
        "linux-gcc-debug": ver(["events"]),
        "old-control": GOOD_VERSION,
        "linux-gcc-control": GOOD_VERSION,
        "broken": None,
    }
    result = planned(root, versions)
    check(isinstance(result, tuple), f"everything is there: a command, not {result}")
    command, notes, path = result
    config = root / "build" / "linux-gcc-control" / "examples" / "ecu_main" / "simulation.live.yaml"
    check(command == ["/bin/uv", "run", "--project", str(root), "vehicle-sil-gui", "--launcher", str(wanted), str(config)],
          f"the command: uv run vehicle-sil-gui with the newest launcher that has the Control Server and its example ({command})")
    check(notes == ["launcher build/linux-gcc-control/tools/launch/" + NAME +
                    ", configuration build/linux-gcc-control/examples/ecu_main/simulation.live.yaml"],
          f"one line that says which launcher and configuration ({notes})")
    check(path == [], f"a build without bridges: nothing for PATH ({path})")
    command, _, _ = planned(root, versions, "--port", "8765", "--no-browser", "--json")
    check(command[-5:] == ["--port", "8765", "--no-browser", "--json", str(config)],
          f"--port, --no-browser and --json go to the GUI server, the configuration last ({command})")


def test_skips_newer_incompatible_version_and_missing_features_and_dangling_symlinks(root: Path) -> None:
    """PR #828 follow-up ③: auto-discovery checks full version/schema/features, ignores dangling symlinks,
    picks newest conforming build with its matching example & bridges, and never overrides explicit --launcher."""
    web(root)
    newer_old_ver = build(root, "newer-old-ver", age_s=0)
    newer_missing_feat = build(root, "newer-missing-feat", age_s=10)
    newer_bad_schema = build(root, "newer-bad-schema", age_s=20)
    conforming = build(root, "older-conforming", age_s=100)
    build(root, "oldest-conforming", age_s=200)
    # Add a bridge only to older-conforming to confirm bridges come from the selected build.
    exe = conforming.suffix
    conforming_bridge = root / "build" / "older-conforming" / "bridges" / "ethernet"
    touch(conforming_bridge / f"vehicle_sil_ethernet_bridge{exe}")
    touch(root / "build" / "newer-old-ver" / "bridges" / "socketcan" / f"vehicle_sil_socketcan_bridge{exe}")

    # Dangling symlink under build/*/tools/launch/ must not crash auto-discovery.
    if os.name != "nt":
        dangling_dir = root / "build" / "dangling" / "tools" / "launch"
        dangling_dir.mkdir(parents=True, exist_ok=True)
        (dangling_dir / NAME).symlink_to(root / "does-not-exist-target")

    missing_non_ctrl = [f for f in ALL if f != "stdin-run-until"]
    versions = {
        "newer-old-ver": ver(ALL, product="0.11.0"),
        "newer-missing-feat": ver(missing_non_ctrl),
        "newer-bad-schema": ver(ALL, schema=99),
        "older-conforming": GOOD_VERSION,
        "oldest-conforming": GOOD_VERSION,
    }
    result = planned(root, versions)
    check(isinstance(result, tuple), f"selects older conforming build over newer incompatible ones ({result})")
    command, notes, bridges = result
    expected_cfg = root / "build" / "older-conforming" / "examples" / "ecu_main" / "simulation.live.yaml"
    check(command[command.index("--launcher") + 1] == str(conforming),
          f"selected launcher is older-conforming ({command})")
    check(command[-1] == str(expected_cfg),
          f"selected config belongs to older-conforming ({command})")
    check(bridges == [conforming_bridge],
          f"selected bridges belong to older-conforming ({bridges})")

    # Explicit --launcher pointing to the newer old-version build MUST fail Usage (exit 2), NEVER switch to older-conforming.
    explicit_old = planned(root, versions, "--launcher", str(newer_old_ver), kind=run_gui.Usage)
    check(isinstance(explicit_old, str) and "version mismatch" in explicit_old and "0.11.0" in explicit_old
          and run_gui.GUI_VERSION in explicit_old,
          f"explicit old-version --launcher fails Usage without fallback ({explicit_old})")

    # Explicit --launcher missing a non-control required feature MUST fail Usage (exit 2), NEVER switch.
    explicit_feat = planned(root, versions, "--launcher", str(newer_missing_feat), kind=run_gui.Usage)
    check(isinstance(explicit_feat, str) and "stdin-run-until" in explicit_feat,
          f"explicit missing-feature --launcher fails Usage without fallback ({explicit_feat})")

    # Explicit --launcher with bad schema MUST fail Usage (exit 2).
    explicit_schema = planned(root, versions, "--launcher", str(newer_bad_schema), kind=run_gui.Usage)
    check(isinstance(explicit_schema, str) and "vehicle_sil_launch v1" in explicit_schema,
          f"explicit bad-schema --launcher fails Usage without fallback ({explicit_schema})")

    # When NO candidates conform, auto-discovery reports per-candidate rejection reasons for all of them.
    all_bad_versions = {
        "newer-old-ver": ver(ALL, product="0.11.0"),
        "newer-missing-feat": ver(missing_non_ctrl),
        "newer-bad-schema": ver(ALL, schema=99),
        "older-conforming": (None, "'version --json' returned invalid JSON"),
        "oldest-conforming": ver([f for f in ALL if f != "control-server"]),
    }
    all_bad = planned(root, all_bad_versions, kind=run_gui.Missing)
    check(isinstance(all_bad, str)
          and "newer-old-ver" in all_bad and "version mismatch" in all_bad
          and "newer-missing-feat" in all_bad and "stdin-run-until" in all_bad
          and "newer-bad-schema" in all_bad and "vehicle_sil_launch v1" in all_bad
          and "older-conforming" in all_bad and "invalid JSON" in all_bad
          and "oldest-conforming" in all_bad and "control-server" in all_bad,
          f"all-rejected lists per-candidate reasons ({all_bad})")


def test_nothing_built(root: Path) -> None:
    web(root)
    said = planned(root, {}, kind=run_gui.Missing)
    check(isinstance(said, str) and "nothing is built yet" in said, f"no build at all: it says so ({said})")
    check(isinstance(said, str) and said.startswith("run-gui: no "), f"from the repository's directory: no line about where ({said})")
    # From another directory: where to type the commands, first.
    said = planned(root, {}, cwd=root / "build", kind=run_gui.Missing)
    check(isinstance(said, str) and said.startswith(f"run-gui: run the commands below in {root} (cd {shlex.quote(str(root))})\nrun-gui: no "),
          f"from another directory: the directory to run the commands in comes first ({said})")
    for windows, lines in ((False, ["  cmake --preset linux-gcc-control\n", "  cmake --build --preset linux-gcc-control\n"]),
                           (True, ["  cmake --preset windows-mingw-control\n",
                                   "  cmake --build --preset windows-mingw-control\n"])):
        try:
            run_gui.find_launcher(root, probe({}), NAME, windows)
            check(False, "find_launcher raises when nothing is built")
        except run_gui.Missing as e:
            check(all(line in str(e) for line in lines), f"the commands to type, each on a line (windows={windows}): {e}")
            check("downloads and builds gRPC" in str(e) and ("pacman -S mingw-w64-ucrt-x86_64-grpc" in str(e)) == windows,
                  f"where gRPC comes from; the MSYS2 package on Windows only (windows={windows}): {e}")


def test_no_control_server(root: Path) -> None:
    web(root)
    build(root, "linux-gcc-debug")
    build(root, "linux-gcc-release", age_s=10)
    no_ctrl = [f for f in ALL if f != "control-server"]
    said = planned(root, {"linux-gcc-debug": ver(no_ctrl), "linux-gcc-release": None}, kind=run_gui.Missing)
    check(isinstance(said, str) and f"run-gui: no compatible {NAME} under build/" in said,
          f"launchers without the Control Server: it says so ({said})")
    check(f"  build/linux-gcc-debug/tools/launch/{NAME}: built without the Control Server (missing required feature 'control-server'" in said and
          f"  build/linux-gcc-release/tools/launch/{NAME}: 'version --json' failed\n" in said,
          f"it lists what it found and why each does not do ({said})")
    check("cmake --build --preset linux-gcc-control" in said and "--launcher" not in said,
          f"it says how to build a control launcher and gives no --launcher fallback ({said})")
    # Explicit --launcher without control-server is rejected with Usage (exit 2), never warned and continued.
    debug_launcher = str(root / "build" / "linux-gcc-debug" / "tools" / "launch" / NAME)
    rejected = planned(root, {"linux-gcc-debug": ver(no_ctrl)}, "--launcher", debug_launcher, kind=run_gui.Usage)
    check(isinstance(rejected, str) and "built without the Control Server" in rejected
          and "missing required feature 'control-server'" in rejected
          and "cmake --preset linux-gcc-control" in rejected and "warning:" not in rejected,
          f"--launcher without the Control Server is Usage on Linux ({rejected})")
    rejected_win = planned(root, {"linux-gcc-debug": ver(no_ctrl)}, "--launcher", debug_launcher, windows=True,
                           kind=run_gui.Usage)
    check(isinstance(rejected_win, str) and "windows-mingw-control" in rejected_win
          and "MSYS2 UCRT64" in rejected_win and "uv's managed Windows CPython" in rejected_win,
          f"--launcher without the Control Server on Windows names windows-mingw-control ({rejected_win})")
    # Explicit --launcher without initial-control-v1 is also rejected with Usage (exit 2).
    no_init = [f for f in ALL if f != "initial-control-v1"]
    rejected_no_init = planned(root, {"linux-gcc-debug": ver(no_init)}, "--launcher", debug_launcher,
                               kind=run_gui.Usage)
    check(isinstance(rejected_no_init, str) and "initial-control-v1" in rejected_no_init,
          f"--launcher without initial-control-v1 is Usage ({rejected_no_init})")
    # Explicit --launcher whose version --json fails is also rejected with Usage (exit 2).
    broken_launcher = str(root / "build" / "linux-gcc-release" / "tools" / "launch" / NAME)
    rejected_broken = planned(root, {"linux-gcc-release": None}, "--launcher", broken_launcher, kind=run_gui.Usage)
    check(isinstance(rejected_broken, str) and "'version --json' failed" in rejected_broken
          and "cmake --preset linux-gcc-control" in rejected_broken,
          f"--launcher with broken version --json is Usage ({rejected_broken})")


def test_example_not_built(root: Path) -> None:
    web(root)
    build(root, "linux-gcc-control", example=False)
    touch(root / "build" / "linux-gcc-control" / "CMakeCache.txt")
    said = planned(root, {"linux-gcc-control": GOOD_VERSION}, kind=run_gui.Missing)
    check(isinstance(said, str) and said.startswith("run-gui: build/linux-gcc-control/examples/ecu_main/simulation.live.yaml is not there")
          and "\n  cmake --build build/linux-gcc-control\n" in said, f"the example is not built: the command that builds it ({said})")
    # The configuration alone (copied when CMake configured) is not enough: its ECUs are looked for too.
    launcher = build(root, "half")
    touch(root / "build" / "half" / "CMakeCache.txt")
    (root / "build" / "half" / "examples" / "ecu_main" / "engine" / f"vehicle_sil_engine_ecu{launcher.suffix}").unlink()
    said = planned(root, {"half": GOOD_VERSION, "linux-gcc-control": None})
    check(isinstance(said, str) and f"run-gui: build/half/examples/ecu_main/engine/vehicle_sil_engine_ecu{launcher.suffix} is not there"
          in said and "\n  cmake --build build/half\n" in said, f"an ECU of the example is not built ({said})")
    # A configuration of one's own needs no example.
    mine = touch(root / "mine" / "simulation.yaml")
    result = planned(root, {"linux-gcc-control": GOOD_VERSION}, str(mine))
    check(isinstance(result, tuple) and result[0][-1] == str(mine), f"a configuration given by hand is the one shown ({result})")
    said = planned(root, {"linux-gcc-control": GOOD_VERSION}, str(root / "nowhere.yaml"), kind=run_gui.Usage)
    check(isinstance(said, str) and "nowhere.yaml: no such file" in said, f"a configuration that is not there ({said})")
    # A launcher that is not in a build directory (unpacked tools): no cmake --build, the configuration is asked for.
    tools = touch(root / "tools" / "vehicle-sil" / "bin" / NAME)
    said = planned(root, {"tools": GOOD_VERSION}, "--launcher", str(tools), kind=run_gui.Usage)
    check(isinstance(said, str) and said == f"run-gui: --launcher tools/vehicle-sil/bin/{NAME} is not in a build directory of this "
          "repository, so there is no example next to it. Give the configuration to show: scripts/run-gui.py --launcher "
          f"tools/vehicle-sil/bin/{NAME} <simulation.yaml>", f"a launcher outside a build directory, no configuration ({said})")
    result = planned(root, {"tools": GOOD_VERSION}, "--launcher", str(tools), str(mine))
    check(isinstance(result, tuple) and result[0][-1] == str(mine), f"that launcher with a configuration ({result})")


def test_everything_missing_is_said_at_once(root: Path) -> None:
    build(root, "linux-gcc-control")

    def no_uv() -> str:
        raise run_gui.Missing("uv is not on the PATH")

    said = planned(root, {"linux-gcc-control": GOOD_VERSION}, uv=no_uv, kind=run_gui.Missing)
    check(isinstance(said, str) and "run-gui: the screen is not built (gui/web/dist/browser/index.html is not there)" in said
          and "  npm --prefix gui/web ci\n  npm --prefix gui/web run build\n" in said and "cd gui/web" not in said,
          f"the screen is not built: commands that leave the directory as it is ({said})")
    check("\nrun-gui: uv is not on the PATH" in said, f"and uv, in the same run ({said})")
    said = planned(root, {}, "--launcher", str(root / "no" / NAME), kind=run_gui.Usage)
    check(isinstance(said, str) and "--launcher " in said and "no such file" in said and "the screen is not built" in said,
          f"--launcher that is not there, and the screen ({said})")
    # Screen built, but timeline bundle missing: still reports the build command hint.
    touch(root / "gui" / "web" / "dist" / "browser" / "index.html")
    said = planned(root, {"linux-gcc-control": GOOD_VERSION}, kind=run_gui.Missing)
    check(isinstance(said, str)
          and "run-gui: the timeline viewer is not built (build/gui-timeline/vehicle-sil-timeline.js is not there)" in said
          and "  npm --prefix gui/web ci\n  npm --prefix gui/web run build\n" in said,
          f"missing timeline bundle says how to build it ({said})")
    # uv alone has no command to type: no line about the directory, even from elsewhere.
    web(root)
    said = planned(root, {"linux-gcc-control": GOOD_VERSION}, uv=no_uv, cwd=root / "build", kind=run_gui.Missing)
    check(said == "run-gui: uv is not on the PATH", f"only uv is missing, from another directory ({said})")

    # Missing panel entrypoint, internal manifest, invalid manifest, or missing registered chunk fail Missing (exit 1)
    # with the standard build recovery command, in both normal plan() and --dry-run, while --workbench is exempt.
    client_dir = root / "build" / "gui-client"
    manifest_path = client_dir / "vsil-manifest.json"
    chunk_path = client_dir / "chunks" / "chunk-AbCdEf12.mjs"
    saved_manifest = manifest_path.read_text(encoding="utf-8")

    # 1) Missing panel entrypoint
    (client_dir / "vehicle-sil-gui-panel.mjs").unlink()
    said = planned(root, {"linux-gcc-control": GOOD_VERSION}, kind=run_gui.Missing)
    check(isinstance(said, str)
          and "build/gui-client/vehicle-sil-gui-panel.mjs" in said
          and "  npm --prefix gui/web ci\n  npm --prefix gui/web run build\n" in said,
          f"missing panel entrypoint reports standard build recovery ({said})")
    err_dry = io.StringIO()
    with contextlib.redirect_stderr(err_dry):
        code_dry = run_gui.main(["--dry-run"], root, probe=lambda _l: GOOD_VERSION, uv=lambda: "/bin/uv")
    check(code_dry == 1 and "vehicle-sil-gui-panel.mjs" in err_dry.getvalue()
          and "npm --prefix gui/web run build" in err_dry.getvalue(),
          f"--dry-run exits 1 when panel entrypoint is missing ({code_dry}: {err_dry.getvalue()})")
    # --workbench remains exempt from build/gui-client checks
    touch(root / "build" / "gui-workbench" / "browser" / "index.html")
    wb_plan = planned(root, {"linux-gcc-control": GOOD_VERSION}, "--workbench")
    check(isinstance(wb_plan, tuple), f"--workbench stays exempt when panel entrypoint is missing ({wb_plan})")
    touch(client_dir / "vehicle-sil-gui-panel.mjs")

    # 2) Missing internal manifest
    manifest_path.unlink()
    said = planned(root, {"linux-gcc-control": GOOD_VERSION}, kind=run_gui.Missing)
    check(isinstance(said, str)
          and "build/gui-client/vsil-manifest.json" in said
          and "  npm --prefix gui/web ci\n  npm --prefix gui/web run build\n" in said,
          f"missing manifest reports standard build recovery ({said})")

    # 3) Malformed manifest
    manifest_path.write_text("{not-json", encoding="utf-8")
    said = planned(root, {"linux-gcc-control": GOOD_VERSION}, kind=run_gui.Missing)
    check(isinstance(said, str)
          and "build/gui-client/vsil-manifest.json" in said
          and "  npm --prefix gui/web ci\n  npm --prefix gui/web run build\n" in said,
          f"malformed manifest reports standard build recovery ({said})")
    manifest_path.write_text(saved_manifest, encoding="utf-8")

    # 4) Missing registered chunk
    chunk_path.unlink()
    said = planned(root, {"linux-gcc-control": GOOD_VERSION}, kind=run_gui.Missing)
    check(isinstance(said, str)
          and "build/gui-client/chunks/chunk-AbCdEf12.mjs" in said
          and "  npm --prefix gui/web ci\n  npm --prefix gui/web run build\n" in said,
          f"missing registered chunk reports standard build recovery ({said})")
    touch(chunk_path)
    ok_after = planned(root, {"linux-gcc-control": GOOD_VERSION})
    check(isinstance(ok_after, tuple), f"restoring client/panel artifacts passes plan ({ok_after})")


def test_windows_launcher_without_exe(root: Path) -> None:
    """--launcher as the docs of Linux write it: on Windows the .exe next to that name is taken."""
    web(root)
    exe = touch(root / "build" / "windows-mingw-debug" / "tools" / "launch" / "vehicle_sil_launch.exe")
    mine = touch(root / "mine" / "simulation.yaml")
    given = str(exe.with_suffix(""))
    result = planned(root, {"windows-mingw-debug": GOOD_VERSION}, "--launcher", given, str(mine), windows=True)
    check(isinstance(result, tuple) and result[0][6] == str(exe), f"Windows: the .exe of the given name ({result})")
    said = planned(root, {"windows-mingw-debug": GOOD_VERSION}, "--launcher", given, str(mine), windows=False, kind=run_gui.Usage)
    check(isinstance(said, str) and "no such file" in said, f"elsewhere the name is taken as given ({said})")


def test_command_line(root: Path) -> None:
    """The script as a process: exit code 2 and stderr on usage error; in-process main() and CLI flags."""
    p = subprocess.run([sys.executable, "-B", str(SCRIPT), "--dry-run", "--launcher", str(root / "no" / NAME)],
                       capture_output=True, text=True, encoding="utf-8", errors="replace", stdin=subprocess.DEVNULL)
    check(p.returncode == 2 and p.stdout == "" and "run-gui: --launcher " in p.stderr,
          f"a --launcher that is not there: exit code 2, the text on stderr, nothing on stdout ({p.returncode}: {p.stdout} {p.stderr})")
    with contextlib.redirect_stderr(io.StringIO()):
        try:
            run_gui.parse(["--no-such-argument"])
            check(False, "an unknown argument should raise SystemExit(2)")
        except SystemExit as exc:
            check(exc.code == 2, f"an unknown argument: exit code 2 ({exc.code})")
    err = io.StringIO()
    with contextlib.redirect_stderr(err):
        code = run_gui.main(["--dry-run"], root, probe=lambda launcher: None, uv=lambda: "/bin/uv")
    check(code == 1 and "nothing is built yet" in err.getvalue(), f"nothing built: exit code 1 ({code}: {err.getvalue()})")
    # Auto-discovery with only non-control builds exits 1 (Missing); explicit --launcher without control exits 2 (Usage).
    web(root)
    debug_l = build(root, "linux-gcc-debug")
    no_ctrl = ver([f for f in ALL if f != "control-server"])
    err_miss, out_miss = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out_miss), contextlib.redirect_stderr(err_miss):
        code_miss = run_gui.main(["--dry-run"], root, probe=lambda launcher: no_ctrl, uv=lambda: "/bin/uv")
    check(code_miss == 1 and out_miss.getvalue() == "" and "missing required feature 'control-server'" in err_miss.getvalue(),
          f"auto-discovery without control exits 1 with empty stdout ({code_miss}: {err_miss.getvalue()})")
    err_explicit, out_explicit = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out_explicit), contextlib.redirect_stderr(err_explicit):
        code_explicit = run_gui.main(["--dry-run", "--launcher", str(debug_l)], root,
                                     probe=lambda launcher: no_ctrl, uv=lambda: "/bin/uv")
    check(code_explicit == 2 and out_explicit.getvalue() == ""
          and "built without the Control Server" in err_explicit.getvalue(),
          f"explicit --launcher without control exits 2 with empty stdout ({code_explicit}: {err_explicit.getvalue()})")
    # main() with everything there and --dry-run: the command on stderr, nothing started.
    build(root, "linux-gcc-control")
    err = io.StringIO()
    with contextlib.redirect_stderr(err):
        code = run_gui.main(["--dry-run"], root,
                            probe=lambda launcher: GOOD_VERSION if "control" in str(launcher) else no_ctrl,
                            uv=lambda: "/bin/uv")
    check(code == 0 and "run-gui: would run: /bin/uv run --project " in err.getvalue() and
          "run-gui: launcher build/linux-gcc-control/tools/launch/" in err.getvalue(), f"--dry-run ({code}: {err.getvalue()})")
    # --no-auth is forwarded to vehicle-sil-gui only when given.
    default_plan = planned(root, {"linux-gcc-control": GOOD_VERSION})
    no_auth_plan = planned(root, {"linux-gcc-control": GOOD_VERSION}, "--no-auth")
    check(isinstance(default_plan, tuple) and "--no-auth" not in default_plan[0],
          f"default omits --no-auth ({default_plan})")
    check(isinstance(no_auth_plan, tuple) and "--no-auth" in no_auth_plan[0],
          f"--no-auth is forwarded ({no_auth_plan})")
    ext_plan = planned(root, {"linux-gcc-control": GOOD_VERSION}, "--external-registry", "silkit://127.0.0.1:18500")
    check(
        isinstance(ext_plan, tuple)
        and "--external-registry" in ext_plan[0]
        and ext_plan[0][ext_plan[0].index("--external-registry") + 1] == "silkit://127.0.0.1:18500"
        and ext_plan[0][-1].endswith("simulation.live.yaml"),
        f"--external-registry is forwarded before config ({ext_plan})",
    )
    bad_ext = planned(root, {"linux-gcc-control": GOOD_VERSION}, "--external-registry", "silkit://0.0.0.0:8500", kind=run_gui.Usage)
    check(isinstance(bad_ext, str) and "loopback address" in bad_ext,
          f"non-loopback --external-registry is Usage ({bad_ext})")
    bad_port = planned(root, {"linux-gcc-control": GOOD_VERSION}, "--external-registry", "silkit://127.0.0.1:0", kind=run_gui.Usage)
    check(isinstance(bad_port, str) and "silkit://<loopback-host>:<port>" in bad_port,
          f"port 0 --external-registry is Usage ({bad_port})")


def test_bridges_of_the_build_go_on_path(root: Path) -> None:
    """The launcher finds a bridge next to itself or on PATH; a build keeps each in bridges/<name>/, so the
    directories of the bridges the build has go first on the GUI server's PATH (those it lacks do not)."""
    web(root)
    launcher = build(root, "windows-mingw-control")
    exe = launcher.suffix
    bridges = root / "build" / "windows-mingw-control" / "bridges"
    touch(bridges / "vector-xl" / f"vehicle_sil_vector_xl_bridge{exe}")
    touch(bridges / "ethernet" / f"vehicle_sil_ethernet_bridge{exe}")
    (bridges / "socketcan").mkdir()  # configured, but the bridge is not built here
    result = planned(root, {"windows-mingw-control": GOOD_VERSION})
    check(isinstance(result, tuple) and result[2] == [bridges / "vector-xl", bridges / "ethernet"],
          f"the directories of the built bridges, in a fixed order ({result})")
    check(isinstance(result, tuple) and result[1][1] == "bridges of the build on PATH (for --connect): "
          "build/windows-mingw-control/bridges/vector-xl, build/windows-mingw-control/bridges/ethernet",
          f"a line says which ({result})")
    # A launcher outside a build (the tools archive has the bridges next to it): nothing to add.
    tools = touch(root / "tools" / "bin" / NAME)
    config = touch(root / "my" / "simulation.yaml")
    result = planned(root, {root.name: GOOD_VERSION}, "--launcher", str(tools), str(config))
    check(isinstance(result, tuple) and result[2] == [], f"a launcher outside a build: nothing for PATH ({result})")
    # main() hands the PATH to the server it starts.
    seen: dict[str, str] = {}

    class Server:
        def __init__(self, command, env):
            seen["path"] = env["PATH"]

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def wait(self):
            return 0

    def execve(path, argv, env):
        seen["path"] = env["PATH"]

    popen, run_gui.subprocess.Popen = run_gui.subprocess.Popen, Server
    real_execve, run_gui.os.execve = run_gui.os.execve, execve
    try:
        with contextlib.redirect_stderr(io.StringIO()):
            run_gui.main([], root, probe=lambda launcher: GOOD_VERSION, uv=lambda: "/bin/uv")
    finally:
        run_gui.subprocess.Popen, run_gui.os.execve = popen, real_execve
    check(seen.get("path", "").split(os.pathsep)[:2] == [str(bridges / "vector-xl"), str(bridges / "ethernet")],
          f"the server's PATH starts with them ({seen})")


def test_features_of(root: Path) -> None:
    import json as _json

    version, reason = run_gui.probe_launcher(root / "no-such-launcher")
    check(version is None and reason is not None and "cannot execute" in reason,
          f"a launcher that cannot be run reports cannot execute ({version}, {reason})")
    check(run_gui.features_of(root / "no-such-launcher") is None, "a launcher that cannot be run has no features")
    if os.name == "nt":
        return  # (a made-up launcher is a shell script)
    fake = root / "vehicle_sil_launch"
    fake.write_text("#!/bin/sh\necho ok\n", encoding="utf-8")
    fake.chmod(0o644)
    version, reason = run_gui.probe_launcher(fake)
    check(version is None and reason is not None and "cannot execute" in reason,
          f"non-executable launcher reports cannot execute ({version}, {reason})")
    good_json = _json.dumps(GOOD_VERSION)
    fake.write_text(f"#!/bin/sh\nprintf '%s\\n' '{good_json}'\n", encoding="utf-8")
    fake.chmod(0o755)
    check(run_gui.features_of(fake) == ALL, "the features of a compatible version --json")
    # Real subprocess probe rejects older vehicle_sil version even when control-server is present.
    old_json = _json.dumps(ver(ALL, product="0.11.0"))
    fake.write_text(f"#!/bin/sh\nprintf '%s\\n' '{old_json}'\n", encoding="utf-8")
    version, reason = run_gui.probe_launcher(fake)
    check(version is None and reason is not None and "version mismatch" in reason and "0.11.0" in reason,
          f"older version launcher reports version mismatch ({version}, {reason})")
    # Real subprocess probe rejects missing non-control required feature.
    missing_feat_json = _json.dumps(ver([f for f in ALL if f != "request"]))
    fake.write_text(f"#!/bin/sh\nprintf '%s\\n' '{missing_feat_json}'\n", encoding="utf-8")
    version, reason = run_gui.probe_launcher(fake)
    check(version is None and reason is not None and "request" in reason,
          f"launcher missing required feature reports it ({version}, {reason})")
    # Real subprocess probe rejects wrong schema number.
    bad_schema_json = _json.dumps(ver(ALL, schema=2))
    fake.write_text(f"#!/bin/sh\nprintf '%s\\n' '{bad_schema_json}'\n", encoding="utf-8")
    version, reason = run_gui.probe_launcher(fake)
    check(version is None and reason is not None and "vehicle_sil_launch v1" in reason,
          f"wrong schema reports vehicle_sil_launch v1 ({version}, {reason})")
    fake.write_text("#!/bin/sh\necho nonsense\n", encoding="utf-8")
    version, reason = run_gui.probe_launcher(fake)
    check(version is None and reason is not None and "invalid JSON" in reason,
          f"output that is not the version's JSON reports invalid JSON ({version}, {reason})")
    fake.write_text("#!/bin/sh\nexit 4\n", encoding="utf-8")
    version, reason = run_gui.probe_launcher(fake)
    check(version is None and reason is not None and "exit 4" in reason,
          f"a launcher that fails reports exit code ({version}, {reason})")
    # End-to-end auto-discovery with real executable scripts: newer old-version vs older current-version.
    e2e_root = root / "e2e_real_probe"
    web(e2e_root)
    old_exe = build(e2e_root, "newer-old-ver", age_s=0)
    old_exe.write_text(f"#!/bin/sh\nprintf '%s\\n' '{old_json}'\n", encoding="utf-8")
    old_exe.chmod(0o755)
    cur_exe = build(e2e_root, "older-cur-ver", age_s=120)
    cur_exe.write_text(f"#!/bin/sh\nprintf '%s\\n' '{good_json}'\n", encoding="utf-8")
    cur_exe.chmod(0o755)
    old_t = cur_exe.stat().st_mtime - 120
    os.utime(cur_exe, (old_t, old_t))
    e2e_cmd, _, _ = run_gui.plan(arguments(), e2e_root, uv=lambda: "/bin/uv", cwd=e2e_root, windows=False)
    check(e2e_cmd[e2e_cmd.index("--launcher") + 1] == str(cur_exe)
          and e2e_cmd[-1] == str(e2e_root / "build" / "older-cur-ver" / "examples" / "ecu_main" / "simulation.live.yaml"),
          f"real probe auto-discovery picks older-cur-ver and its example ({e2e_cmd})")
    # Linux-runnable os.name == 'nt' branch check: main() uses subprocess.Popen instead of os.execve.
    web(root)
    build(root, "windows-mingw-control")
    popen_called: list[bool] = []

    class NtServer:
        def __init__(self, command, env):
            popen_called.append(True)

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def wait(self):
            return 0

    real_name, real_popen, real_execve = run_gui.os.name, run_gui.subprocess.Popen, run_gui.os.execve
    real_plan = run_gui.plan
    planned_args = real_plan(arguments(), root, probe=lambda launcher: GOOD_VERSION, uv=lambda: "/bin/uv", cwd=root, windows=True)
    run_gui.os.name = "nt"
    run_gui.plan = lambda *a, **kw: planned_args
    run_gui.subprocess.Popen = NtServer
    run_gui.os.execve = lambda *a, **kw: (_ for _ in ()).throw(AssertionError("execve must not run on nt"))
    try:
        with contextlib.redirect_stderr(io.StringIO()):
            rc_nt = run_gui.main([], root, probe=lambda launcher: GOOD_VERSION, uv=lambda: "/bin/uv")
    finally:
        run_gui.os.name, run_gui.plan = real_name, real_plan
        run_gui.subprocess.Popen, run_gui.os.execve = real_popen, real_execve
    check(rc_nt == 0 and popen_called == [True], f"os.name=='nt' spawns via Popen ({rc_nt}, {popen_called})")


def test_child_env_sanitized_without_mutating_parent(root: Path) -> None:
    """run-gui.py strips conflicting Python/uv vars in child env only, preserving PYTHONPATH/PYTHONUTF8."""
    web(root)
    build(root, "windows-mingw-control")
    seen_env: dict[str, str] = {}

    class Server:
        def __init__(self, command, env):
            seen_env.clear()
            seen_env.update(env)

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def wait(self):
            return 0

    def execve(path, argv, env):
        seen_env.clear()
        seen_env.update(env)

    polluted = {
        "PYTHONHOME": "/polluted/py313",
        "__PYVENV_LAUNCHER__": "/polluted/shim",
        "VIRTUAL_ENV": "/polluted/other-venv",
        "UV_PYTHON": "3.12",
        "UV_PYTHON_PREFERENCE": "only-system",
        "UV_NO_MANAGED_PYTHON": "1",
        "PYTHONPATH": "/keep/pythonpath",
        "PYTHONUTF8": "1",
        "UV_CACHE_DIR": "/keep/uv-cache",
    }
    saved = {k: os.environ.get(k) for k in polluted}
    os.environ.update(polluted)
    before = dict(os.environ)
    popen, run_gui.subprocess.Popen = run_gui.subprocess.Popen, Server
    real_execve, run_gui.os.execve = run_gui.os.execve, execve
    try:
        with contextlib.redirect_stderr(io.StringIO()):
            run_gui.main([], root, probe=lambda launcher: GOOD_VERSION, uv=lambda: "/bin/uv")
        check(dict(os.environ) == before, "run-gui.py must not mutate parent os.environ")
    finally:
        run_gui.subprocess.Popen, run_gui.os.execve = popen, real_execve
        for k, v in saved.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v
    for stripped in ("PYTHONHOME", "__PYVENV_LAUNCHER__", "VIRTUAL_ENV", "UV_PYTHON",
                     "UV_PYTHON_PREFERENCE", "UV_NO_MANAGED_PYTHON"):
        check(stripped not in seen_env, f"run-gui.py child env strips {stripped}")
    for kept in ("PYTHONPATH", "PYTHONUTF8", "UV_CACHE_DIR"):
        check(seen_env.get(kept) == polluted[kept], f"run-gui.py child env keeps {kept} ({seen_env.get(kept)!r})")


def test_windows_dll_exit_code_formatting(root: Path) -> None:
    """run-gui.py formats Windows NTSTATUS DLL-loading exit codes readably without guessing a DLL name."""
    from unittest import mock

    # STATUS_DLL_NOT_FOUND (0xC0000135): both unsigned and signed forms.
    for code in (3221225781, -1073741515):
        msg = run_gui._format_probe_exit(code, windows=True)
        check("0xC0000135" in msg and str(code) in msg and "STATUS_DLL_NOT_FOUND" in msg,
              f"0xC0000135 formats hex, decimal, and status ({code} -> {msg})")
        check("next to the executable" in msg and "PATH" in msg and "ldd" in msg and "MSYS2 UCRT64" in msg and "rebuild" in msg,
              f"0xC0000135 gives actionable checks ({msg})")
        for specific_dll in ("libstdc++", "libgcc", "libwinpthread", "SilKit", "grpc"):
            check(specific_dll.lower() not in msg.lower(),
                  f"0xC0000135 must not guess specific DLL name {specific_dll!r} ({msg})")
        fake_proc = subprocess.CompletedProcess([], code, stdout="", stderr="")
        with mock.patch.object(run_gui, "WINDOWS", True), mock.patch.object(run_gui.subprocess, "run", return_value=fake_proc):
            ver_out, reason = run_gui.probe_launcher(root / "vehicle_sil_launch.exe")
        check(ver_out is None and reason == msg, f"probe_launcher uses _format_probe_exit for {code} ({reason})")

    # STATUS_ENTRYPOINT_NOT_FOUND (0xC0000139): both unsigned and signed forms.
    for code in (3221225785, -1073741511):
        msg = run_gui._format_probe_exit(code, windows=True)
        check("0xC0000139" in msg and str(code) in msg and "STATUS_ENTRYPOINT_NOT_FOUND" in msg
              and "incompatible or stale DLL" in msg and "ldd" in msg,
              f"0xC0000139 formats incompatible/stale DLL guidance ({code} -> {msg})")

    # Generic NTSTATUS (e.g. STATUS_ACCESS_VIOLATION 0xC0000005): hex + decimal.
    for code in (3221225477, -1073741819):
        msg = run_gui._format_probe_exit(code, windows=True)
        check(msg == f"'version --json' failed (exit 0xC0000005 / {code})",
              f"generic NTSTATUS includes hex and decimal ({code} -> {msg})")

    # Normal non-zero exit on Windows stays plain.
    check(run_gui._format_probe_exit(1, windows=True) == "'version --json' failed (exit 1)",
          "normal non-zero exit on Windows has no NTSTATUS formatting")

    # Non-Windows stays plain even for large / negative exit codes.
    for code in (1, 3221225781, -1073741515):
        msg = run_gui._format_probe_exit(code, windows=False)
        check(msg == f"'version --json' failed (exit {code})",
              f"Linux formatting stays plain for {code} ({msg})")
        fake_proc = subprocess.CompletedProcess([], code, stdout="", stderr="")
        with mock.patch.object(run_gui, "WINDOWS", False), mock.patch.object(run_gui.subprocess, "run", return_value=fake_proc):
            ver_out, reason = run_gui.probe_launcher(root / "vehicle_sil_launch")
        check(ver_out is None and reason == f"'version --json' failed (exit {code})",
              f"Linux probe_launcher stays plain for {code} ({reason})")


def main() -> int:
    with tempfile.TemporaryDirectory() as tmp:
        for test in (test_takes_the_newest_launcher_with_the_control_server,
                     test_skips_newer_incompatible_version_and_missing_features_and_dangling_symlinks,
                     test_nothing_built, test_no_control_server,
                     test_example_not_built, test_everything_missing_is_said_at_once, test_windows_launcher_without_exe,
                     test_command_line, test_bridges_of_the_build_go_on_path, test_features_of,
                     test_child_env_sanitized_without_mutating_parent, test_windows_dll_exit_code_formatting):
            d = Path(tmp).resolve() / test.__name__
            d.mkdir()
            test(d)
    print(f"{'FAILED' if failures else 'passed'}: {len(failures)} failures")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
