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
ALL = ["events", "stdin-commands", "control-server"]
failures: list[str] = []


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


def probe(features: dict[str, list[str] | None]):
    return lambda launcher: features.get(launcher.parts[-4])


def arguments(*argv: str) -> argparse.Namespace:
    return run_gui.parse(list(argv))


def planned(root: Path, features: dict[str, list[str] | None], *argv: str, uv=lambda: "/bin/uv", cwd: Path | None = None,
            windows: bool = False, kind: type | None = None):
    """(command, notes, path) or the text of what is missing. `kind`: the exception that text must come as."""
    try:
        return run_gui.plan(arguments(*argv), root, probe(features), uv, cwd or root, windows)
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
    features = {"linux-gcc-debug": ["events"], "old-control": ALL, "linux-gcc-control": ALL, "broken": None}
    result = planned(root, features)
    check(isinstance(result, tuple), f"everything is there: a command, not {result}")
    command, notes, path = result
    config = root / "build" / "linux-gcc-control" / "examples" / "ecu_main" / "simulation.live.yaml"
    check(command == ["/bin/uv", "run", "--project", str(root), "vehicle-sil-gui", "--launcher", str(wanted), str(config)],
          f"the command: uv run vehicle-sil-gui with the newest launcher that has the Control Server and its example ({command})")
    check(notes == ["launcher build/linux-gcc-control/tools/launch/" + NAME +
                    ", configuration build/linux-gcc-control/examples/ecu_main/simulation.live.yaml"],
          f"one line that says which launcher and configuration ({notes})")
    check(path == [], f"a build without bridges: nothing for PATH ({path})")
    command, _, _ = planned(root, features, "--port", "8765", "--no-browser", "--json")
    check(command[-5:] == ["--port", "8765", "--no-browser", "--json", str(config)],
          f"--port, --no-browser and --json go to the GUI server, the configuration last ({command})")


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
    said = planned(root, {"linux-gcc-debug": ["events"], "linux-gcc-release": None}, kind=run_gui.Missing)
    check(isinstance(said, str) and "run-gui: no " + NAME + " with the Control Server under build/" in said,
          f"launchers without the Control Server: it says so ({said})")
    check(f"  build/linux-gcc-debug/tools/launch/{NAME}: built without the Control Server (missing feature 'control-server')\n" in said and
          f"  build/linux-gcc-release/tools/launch/{NAME}: 'version --json' failed\n" in said,
          f"it lists what it found and why each does not do ({said})")
    check("cmake --build --preset linux-gcc-control" in said and "--launcher" not in said,
          f"it says how to build a control launcher and gives no --launcher fallback ({said})")
    # Explicit --launcher without control-server is rejected with Usage (exit 2), never warned and continued.
    debug_launcher = str(root / "build" / "linux-gcc-debug" / "tools" / "launch" / NAME)
    rejected = planned(root, {"linux-gcc-debug": ["events"]}, "--launcher", debug_launcher, kind=run_gui.Usage)
    check(isinstance(rejected, str) and "built without the Control Server" in rejected
          and "missing required feature 'control-server'" in rejected
          and "cmake --preset linux-gcc-control" in rejected and "warning:" not in rejected,
          f"--launcher without the Control Server is Usage on Linux ({rejected})")
    rejected_win = planned(root, {"linux-gcc-debug": ["events"]}, "--launcher", debug_launcher, windows=True,
                           kind=run_gui.Usage)
    check(isinstance(rejected_win, str) and "windows-mingw-control" in rejected_win
          and "MSYS2 UCRT64" in rejected_win and "uv's managed Windows CPython" in rejected_win,
          f"--launcher without the Control Server on Windows names windows-mingw-control ({rejected_win})")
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
    said = planned(root, {"linux-gcc-control": ALL}, kind=run_gui.Missing)
    check(isinstance(said, str) and said.startswith("run-gui: build/linux-gcc-control/examples/ecu_main/simulation.live.yaml is not there")
          and "\n  cmake --build build/linux-gcc-control\n" in said, f"the example is not built: the command that builds it ({said})")
    # The configuration alone (copied when CMake configured) is not enough: its ECUs are looked for too.
    launcher = build(root, "half")
    touch(root / "build" / "half" / "CMakeCache.txt")
    (root / "build" / "half" / "examples" / "ecu_main" / "engine" / f"vehicle_sil_engine_ecu{launcher.suffix}").unlink()
    said = planned(root, {"half": ALL, "linux-gcc-control": None})
    check(isinstance(said, str) and f"run-gui: build/half/examples/ecu_main/engine/vehicle_sil_engine_ecu{launcher.suffix} is not there"
          in said and "\n  cmake --build build/half\n" in said, f"an ECU of the example is not built ({said})")
    # A configuration of one's own needs no example.
    mine = touch(root / "mine" / "simulation.yaml")
    result = planned(root, {"linux-gcc-control": ALL}, str(mine))
    check(isinstance(result, tuple) and result[0][-1] == str(mine), f"a configuration given by hand is the one shown ({result})")
    said = planned(root, {"linux-gcc-control": ALL}, str(root / "nowhere.yaml"), kind=run_gui.Usage)
    check(isinstance(said, str) and "nowhere.yaml: no such file" in said, f"a configuration that is not there ({said})")
    # A launcher that is not in a build directory (unpacked tools): no cmake --build, the configuration is asked for.
    tools = touch(root / "tools" / "vehicle-sil" / "bin" / NAME)
    said = planned(root, {"tools": ALL}, "--launcher", str(tools), kind=run_gui.Usage)
    check(isinstance(said, str) and said == f"run-gui: --launcher tools/vehicle-sil/bin/{NAME} is not in a build directory of this "
          "repository, so there is no example next to it. Give the configuration to show: scripts/run-gui.py --launcher "
          f"tools/vehicle-sil/bin/{NAME} <simulation.yaml>", f"a launcher outside a build directory, no configuration ({said})")
    result = planned(root, {"tools": ALL}, "--launcher", str(tools), str(mine))
    check(isinstance(result, tuple) and result[0][-1] == str(mine), f"that launcher with a configuration ({result})")


def test_everything_missing_is_said_at_once(root: Path) -> None:
    build(root, "linux-gcc-control")

    def no_uv() -> str:
        raise run_gui.Missing("uv is not on the PATH")

    said = planned(root, {"linux-gcc-control": ALL}, uv=no_uv, kind=run_gui.Missing)
    check(isinstance(said, str) and "run-gui: the screen is not built (gui/web/dist/browser/index.html is not there)" in said
          and "  npm --prefix gui/web ci\n  npm --prefix gui/web run build\n" in said and "cd gui/web" not in said,
          f"the screen is not built: commands that leave the directory as it is ({said})")
    check("\nrun-gui: uv is not on the PATH" in said, f"and uv, in the same run ({said})")
    said = planned(root, {}, "--launcher", str(root / "no" / NAME), kind=run_gui.Usage)
    check(isinstance(said, str) and "--launcher " in said and "no such file" in said and "the screen is not built" in said,
          f"--launcher that is not there, and the screen ({said})")
    # Screen built, but timeline bundle missing: still reports the build command hint.
    touch(root / "gui" / "web" / "dist" / "browser" / "index.html")
    said = planned(root, {"linux-gcc-control": ALL}, kind=run_gui.Missing)
    check(isinstance(said, str)
          and "run-gui: the timeline viewer is not built (build/gui-timeline/vehicle-sil-timeline.js is not there)" in said
          and "  npm --prefix gui/web ci\n  npm --prefix gui/web run build\n" in said,
          f"missing timeline bundle says how to build it ({said})")
    # uv alone has no command to type: no line about the directory, even from elsewhere.
    web(root)
    said = planned(root, {"linux-gcc-control": ALL}, uv=no_uv, cwd=root / "build", kind=run_gui.Missing)
    check(said == "run-gui: uv is not on the PATH", f"only uv is missing, from another directory ({said})")


def test_windows_launcher_without_exe(root: Path) -> None:
    """--launcher as the docs of Linux write it: on Windows the .exe next to that name is taken."""
    web(root)
    exe = touch(root / "build" / "windows-mingw-debug" / "tools" / "launch" / "vehicle_sil_launch.exe")
    mine = touch(root / "mine" / "simulation.yaml")
    given = str(exe.with_suffix(""))
    result = planned(root, {"windows-mingw-debug": ALL}, "--launcher", given, str(mine), windows=True)
    check(isinstance(result, tuple) and result[0][6] == str(exe), f"Windows: the .exe of the given name ({result})")
    said = planned(root, {"windows-mingw-debug": ALL}, "--launcher", given, str(mine), windows=False, kind=run_gui.Usage)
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
    err_miss, out_miss = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out_miss), contextlib.redirect_stderr(err_miss):
        code_miss = run_gui.main(["--dry-run"], root, probe=lambda launcher: ["events"], uv=lambda: "/bin/uv")
    check(code_miss == 1 and out_miss.getvalue() == "" and "missing feature 'control-server'" in err_miss.getvalue(),
          f"auto-discovery without control exits 1 with empty stdout ({code_miss}: {err_miss.getvalue()})")
    err_explicit, out_explicit = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out_explicit), contextlib.redirect_stderr(err_explicit):
        code_explicit = run_gui.main(["--dry-run", "--launcher", str(debug_l)], root,
                                     probe=lambda launcher: ["events"], uv=lambda: "/bin/uv")
    check(code_explicit == 2 and out_explicit.getvalue() == ""
          and "built without the Control Server" in err_explicit.getvalue(),
          f"explicit --launcher without control exits 2 with empty stdout ({code_explicit}: {err_explicit.getvalue()})")
    # main() with everything there and --dry-run: the command on stderr, nothing started.
    build(root, "linux-gcc-control")
    err = io.StringIO()
    with contextlib.redirect_stderr(err):
        code = run_gui.main(["--dry-run"], root, probe=lambda launcher: ALL if "control" in str(launcher) else ["events"],
                            uv=lambda: "/bin/uv")
    check(code == 0 and "run-gui: would run: /bin/uv run --project " in err.getvalue() and
          "run-gui: launcher build/linux-gcc-control/tools/launch/" in err.getvalue(), f"--dry-run ({code}: {err.getvalue()})")
    # --no-auth is forwarded to vehicle-sil-gui only when given.
    default_plan = planned(root, {"linux-gcc-control": ALL})
    no_auth_plan = planned(root, {"linux-gcc-control": ALL}, "--no-auth")
    check(isinstance(default_plan, tuple) and "--no-auth" not in default_plan[0],
          f"default omits --no-auth ({default_plan})")
    check(isinstance(no_auth_plan, tuple) and "--no-auth" in no_auth_plan[0],
          f"--no-auth is forwarded ({no_auth_plan})")
    ext_plan = planned(root, {"linux-gcc-control": ALL}, "--external-registry", "silkit://127.0.0.1:18500")
    check(
        isinstance(ext_plan, tuple)
        and "--external-registry" in ext_plan[0]
        and ext_plan[0][ext_plan[0].index("--external-registry") + 1] == "silkit://127.0.0.1:18500"
        and ext_plan[0][-1].endswith("simulation.live.yaml"),
        f"--external-registry is forwarded before config ({ext_plan})",
    )
    bad_ext = planned(root, {"linux-gcc-control": ALL}, "--external-registry", "silkit://0.0.0.0:8500", kind=run_gui.Usage)
    check(isinstance(bad_ext, str) and "loopback address" in bad_ext,
          f"non-loopback --external-registry is Usage ({bad_ext})")
    bad_port = planned(root, {"linux-gcc-control": ALL}, "--external-registry", "silkit://127.0.0.1:0", kind=run_gui.Usage)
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
    result = planned(root, {"windows-mingw-control": ALL})
    check(isinstance(result, tuple) and result[2] == [bridges / "vector-xl", bridges / "ethernet"],
          f"the directories of the built bridges, in a fixed order ({result})")
    check(isinstance(result, tuple) and result[1][1] == "bridges of the build on PATH (for --connect): "
          "build/windows-mingw-control/bridges/vector-xl, build/windows-mingw-control/bridges/ethernet",
          f"a line says which ({result})")
    # A launcher outside a build (the tools archive has the bridges next to it): nothing to add.
    tools = touch(root / "tools" / "bin" / NAME)
    config = touch(root / "my" / "simulation.yaml")
    result = planned(root, {root.name: ALL}, "--launcher", str(tools), str(config))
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
            run_gui.main([], root, probe=lambda launcher: ALL, uv=lambda: "/bin/uv")
    finally:
        run_gui.subprocess.Popen, run_gui.os.execve = popen, real_execve
    check(seen.get("path", "").split(os.pathsep)[:2] == [str(bridges / "vector-xl"), str(bridges / "ethernet")],
          f"the server's PATH starts with them ({seen})")


def test_features_of(root: Path) -> None:
    feats, reason = run_gui.probe_launcher(root / "no-such-launcher")
    check(feats is None and reason is not None and "cannot execute" in reason,
          f"a launcher that cannot be run reports cannot execute ({feats}, {reason})")
    check(run_gui.features_of(root / "no-such-launcher") is None, "a launcher that cannot be run has no features")
    if os.name == "nt":
        return  # (a made-up launcher is a shell script)
    fake = root / "vehicle_sil_launch"
    fake.write_text("#!/bin/sh\necho ok\n", encoding="utf-8")
    fake.chmod(0o644)
    feats, reason = run_gui.probe_launcher(fake)
    check(feats is None and reason is not None and "cannot execute" in reason,
          f"non-executable launcher reports cannot execute ({feats}, {reason})")
    fake.write_text('#!/bin/sh\necho \'{"vehicle_sil_launch": 1, "features": ["events", "control-server"]}\'\n', encoding="utf-8")
    fake.chmod(0o755)
    check(run_gui.features_of(fake) == ["events", "control-server"], "the features of version --json")
    fake.write_text("#!/bin/sh\necho nonsense\n", encoding="utf-8")
    feats, reason = run_gui.probe_launcher(fake)
    check(feats is None and reason is not None and "invalid JSON" in reason,
          f"output that is not the version's JSON reports invalid JSON ({feats}, {reason})")
    fake.write_text("#!/bin/sh\nexit 4\n", encoding="utf-8")
    feats, reason = run_gui.probe_launcher(fake)
    check(feats is None and reason is not None and "exit 4" in reason,
          f"a launcher that fails reports exit code ({feats}, {reason})")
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
    planned_args = real_plan(arguments(), root, probe=lambda launcher: ALL, uv=lambda: "/bin/uv", cwd=root, windows=True)
    run_gui.os.name = "nt"
    run_gui.plan = lambda *a, **kw: planned_args
    run_gui.subprocess.Popen = NtServer
    run_gui.os.execve = lambda *a, **kw: (_ for _ in ()).throw(AssertionError("execve must not run on nt"))
    try:
        with contextlib.redirect_stderr(io.StringIO()):
            rc_nt = run_gui.main([], root, probe=lambda launcher: ALL, uv=lambda: "/bin/uv")
    finally:
        run_gui.os.name, run_gui.plan = real_name, real_plan
        run_gui.subprocess.Popen, run_gui.os.execve = real_popen, real_execve
    check(rc_nt == 0 and popen_called == [True], f"os.name=='nt' spawns via Popen ({rc_nt}, {popen_called})")


def main() -> int:
    with tempfile.TemporaryDirectory() as tmp:
        for test in (test_takes_the_newest_launcher_with_the_control_server, test_nothing_built, test_no_control_server,
                     test_example_not_built, test_everything_missing_is_said_at_once, test_windows_launcher_without_exe,
                     test_command_line, test_bridges_of_the_build_go_on_path, test_features_of):
            d = Path(tmp).resolve() / test.__name__
            d.mkdir()
            test(d)
    print(f"{'FAILED' if failures else 'passed'}: {len(failures)} failures")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
