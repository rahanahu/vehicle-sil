"""Compare launch test layouts on one disposable Release runner per platform."""

import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time


def split_events(root: Path) -> str:
    path = root / "tests" / "launch" / "test_events.cpp"
    stream = path.with_name("test_event_stream.cpp")
    fixture = path.with_name("event_sink_fixture.hpp")
    assert not stream.exists() and not fixture.exists()
    old = path.read_text(encoding="utf-8")
    lines = old.splitlines(keepends=True)

    def part(a, b=None):
        return "".join(lines[a - 1:None if b is None else b - 1])

    # Half-open ranges of e4400610. Only the controller tests and the final
    # command-parser test construct real participants or a registry.
    assert part(1184).startswith("TEST_CASE(time_commands_between_the_controller")
    assert part(1779).startswith("TEST_CASE(the_input_is_cut_into_lines")
    assert part(2857).startswith("TEST_CASE(command_parser_rejects_duplicate_keys")
    assert part(231).startswith("Command stop_command()")
    assert part(39).startswith("namespace {")
    # Sink, seq_of and shape are needed by both translation units. Keep internal
    # linkage, but leave stop_command and time_of with their only consumers.
    common = (
        lines[0] + '\n#pragma once\n\n#include "test_harness.hpp"\n'
        '#include "vehicle_sil/launch/events.hpp"\n'
        '#include <string_view>\n#include <utility>\n' + part(20, 32)
        + 'namespace {\nusing namespace std::chrono_literals;\n'
        'using namespace vehicle_sil::launch;\n\n'
        + part(41, 231).rstrip() + '\n\n} // namespace\n'
    )
    shared = '#include "event_sink_fixture.hpp"\n\n'
    heavy = part(1, 32) + shared + part(32, 39) + part(1184, 1779) + part(2857)
    light = (
        part(1, 9) + part(12, 13) + part(15, 20)
        + '#include "vehicle_sil/runner/time_commands.hpp"\n'
        '#include "vehicle_sil/core/sim_time.hpp"\n'
        '#include <algorithm>\n#include <array>\n#include <exception>\n#include <span>\n'
        + part(20, 32) + shared + part(32, 41) + part(231, 1184) + part(1779, 2857).rstrip() + '\n'
    )
    def names(text):
        return re.findall(r"^TEST_CASE\((\w+)\)", text, re.M)
    assert len(names(old)) == 46 and sorted(names(old)) == sorted(names(light) + names(heavy))
    assert not any(token in light + common for token in (
        "ParticipantRuntime", "SimulationController", "InProcessRegistry",
        "silkit_test_util.hpp", "participant_runtime.hpp", "simulation_controller.hpp",
    ))
    fixture.write_text(common, encoding="utf-8")
    stream.write_text(light, encoding="utf-8")
    path.write_text(heavy, encoding="utf-8")
    return stream.name


def split_run(root: Path) -> str:
    src = root / "tests/launch/test_run.cpp"
    dst = src.with_name("test_run_scenario_reports.cpp")
    original = src.read_text(encoding="utf-8")
    support = (root / "tests/runner/run_support.hpp").read_text(encoding="utf-8")
    fixtures = support[support.index("namespace vehicle_sil::runner::test::run_support {"):]
    assert "inline RunOutcome passed_run()" in fixtures
    shared = original[:original.index('#include "run_support.hpp"')]
    shared += original[original.index('#include "launch_test_util.hpp"'):original.index('#include "vehicle_sil/runner/detail/run_close.hpp"')]
    shared += (
        '#include "vehicle_sil/runner/run_outcome.hpp"\n'
        '#include "vehicle_sil/scenario/scenario.hpp"\n'
        '#include "vehicle_sil/scenario/scenario_check.hpp"\n'
        '\n#include <algorithm>\n#include <chrono>\n#include <csignal>\n#include <cstdint>\n'
        '#include <filesystem>\n#include <fstream>\n#include <map>\n#include <optional>\n'
        '#include <string>\n#include <string_view>\n#include <system_error>\n#include <utility>\n#include <vector>\n\n'
    )
    shared += fixtures.rstrip() + "\n\n"
    shared += original[original.index("using namespace std::chrono_literals;"):original.index("/// passed_run() at speed")]
    start = original.index("TEST_CASE(a_run_that_ended_normally")
    middle = original.index("TEST_CASE(step_provenance_surfaces")
    end = original.index("TEST_CASE(reap_unconfirmed_is_emitted")
    primary = shared + original[original.index("/// passed_run() at speed"):middle] + original[end:]
    scenarios = shared + original[original.index("/// A report of `outcome`"):start] + original[middle:end].rstrip() + "\n"
    tests = r"^TEST_CASE\((\w+)\)"
    before = re.findall(tests, original, re.M)
    after = re.findall(tests, primary + "\n" + scenarios, re.M)
    assert before and sorted(before) == sorted(after) and not dst.exists()
    dst.write_text(scenarios, encoding="utf-8")
    src.write_text(primary, encoding="utf-8")
    return dst.name


def lean_launch(root: Path) -> str:
    folder = root / "tests/launch"
    source = folder / "test_run_controls.cpp"
    local = folder / "test_run_controls_local.cpp"
    if local.exists():
        raise FileExistsError(local)
    text = source.read_text(encoding="utf-8")
    support = (root / "tests/runner/run_controls_support.hpp").read_text(encoding="utf-8")
    state = text.index("TEST_CASE(the_state_says_what_is_taken_before_during_and_after_the_simulation)")
    resume = text.index("TEST_CASE(a_run_until_of_stdin_is_refused_by_the_time_lock_and_the_state_says_so)")
    server = text.index("TEST_CASE(ended_control_server_survives_controls_destruction_after_start_and_end)")
    # command() and request_of() have internal linkage. Keep each definition identical.
    prelude = text[:text.index("/// The events as written, in memory.")]
    request = text[text.index("/// The request of a run of"):text.index("TEST_CASE(a_run_without_controls_makes_its_own_and_writes_its_phases)")]
    attached = prelude + request + text[state:resume] + text[server:]
    light = text[:state] + text[resume:server]
    # Reuse the exact Told definition without editing the shared runner header.
    namespace = "namespace vehicle_sil::runner::test::run_controls_support {"
    fixture = support[support.index(namespace):].strip()
    light = light.replace('#include "run_controls_support.hpp"\n', '')
    light = light.replace('#include "silkit_test_util.hpp"', '#include "test_timeout_scale.hpp"')
    light = light.replace('#include "vehicle_sil/core/simulation_controller.hpp"\n', '')
    light = light.replace('#include "time_commands_internal.hpp"\n', '')
    light = light.replace('#include <cstddef>', '#include <cstddef>\n#include <cstdint>\n#include <utility>')
    marker = "using namespace vehicle_sil::runner::test::run_controls_support;"
    light = light.replace(marker, fixture + "\n\n" + marker)
    if (attached.count("TEST_CASE("), light.count("TEST_CASE(")) != (3, 17):
        raise ValueError("Unexpected launcher control test layout")
    if any(token in light for token in ("SimulationController", "ParticipantRuntime", "silkit_test_util", "run_controls_support.hpp")):
        raise ValueError("Unexpected launcher controller dependency")
    local.write_text(light.rstrip() + "\n", encoding="utf-8")
    source.write_text(attached, encoding="utf-8")
    return local.name


ROOT = Path.cwd()
TEST = ROOT / "tests/launch"
PRESET = sys.argv[1]
BUILD = ROOT / "build" / PRESET
TARGET = "tests/launch/all"
PREFIX = "tests/launch/CMakeFiles/"
HARNESS = PREFIX + "vehicle_sil_launch_tests.dir/"
JOBS = str(os.cpu_count() or 4)
CASE = re.compile(r"^\s*TEST_CASE\s*\(\s*(\w+)\s*\)", re.M)
CORE = ("vehicle_sil/core/participant_runtime.hpp", "vehicle_sil/core/simulation_controller.hpp")


def run(*args, cwd=ROOT, env=None):
    proc = subprocess.run(args, cwd=cwd, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    output = proc.stdout.decode(errors="replace")
    if proc.returncode:
        print("\n".join(x[:300] for x in output.splitlines()
                        if "error:" in x or "FAILED" in x)[:2400], output[-1400:])
        proc.check_returncode()
    return output


def objects():
    entries = {}
    for line in (BUILD / ".ninja_log").read_text(encoding="utf-8", errors="replace").splitlines():
        if line.startswith("#") or not line:
            continue
        a, b, stamp, path, *_ = line.split("\t")
        path = path.replace("\\", "/")
        if path.startswith(PREFIX) and path.endswith((".obj", ".o", ".gch")):
            entries[path] = (int(a), int(b), stamp)
    return entries


def measured(names, label, cache):
    before = objects()
    # Invalidate only generated target objects. Production prerequisites are warm.
    for name in names:
        file = (BUILD / name).resolve()
        if not file.is_relative_to((BUILD / PREFIX).resolve()) or file.suffix not in (".o", ".obj", ".gch"):
            raise ValueError(name)
        file.unlink(missing_ok=True)
    env = dict(os.environ, CCACHE_DIR=cache)
    run("ccache", "-z", env=env)
    start = time.monotonic()
    run("ninja", "-j", JOBS, TARGET, cwd=BUILD, env=env)
    wall = round(time.monotonic() - start, 3)
    stats = run("ccache", "-s", "-v", env=env)

    changed = {k[len(PREFIX):]: b - a for k, (a, b, t) in objects().items() if before.get(k) != (a, b, t)}
    if not changed or any(k[len(PREFIX):] not in changed for k in names):
        raise RuntimeError((label, names, changed))
    print(label, wall, len(changed))
    return dict(seconds=wall, ms=changed, hits=[x.strip() for x in stats.splitlines() if "Hits:" in x][:1])


def impact(active):
    selected = set()
    for line in run("ninja", "-t", "deps", cwd=BUILD).replace("\\", "/").splitlines():
        if ": #deps " in line:
            name = line.split(": #deps ")[0] if "(VALID)" in line else None
        elif name in active and line.strip().endswith(CORE):
            selected.add(name)
    if not selected:
        raise ValueError("missing controller dependencies")
    return selected


def cases():
    text = (TEST / "CMakeLists.txt").read_text(encoding="utf-8")
    sources = text.split("  SOURCES\n", 1)[1].split("  LINK ", 1)[0].split()
    return {p: CASE.findall((TEST / p).read_text(encoding="utf-8")) for p in sources}


def check_launch():
    directory = str(BUILD / "tests/launch")
    listing = json.loads(run("ctest", "--test-dir", directory, "--show-only=json-v1"))
    names = [t["name"] for t in listing["tests"]
             if any("vehicle_sil_launch_tests" in arg for arg in t.get("command", []))]
    assert len(names) >= 26 and any("registration" in n for n in names), names
    pattern = "^(" + "|".join(re.escape(x) for x in names) + ")$"
    start = time.monotonic()
    output = run("ctest", "--test-dir", directory, "-R", pattern,
                 "-j", JOBS, "--no-tests=error", "--output-on-failure")
    elapsed = round(time.monotonic()-start, 3)
    print(output[-600:])
    return elapsed, len(names)


def trial(kind, number, baseline):
    files = {"events": "test_events.cpp", "run": "test_run.cpp", "controls": "test_run_controls.cpp"}
    light = files.copy()
    cm = TEST / "CMakeLists.txt"
    if kind == "H":
        new = [split_events(ROOT), split_run(ROOT), lean_launch(ROOT)]
        light.update({k: v for k, v in zip(files, new) if v})
        s = cm.read_text(encoding="utf-8")
        for marker in ("  SOURCES\n", "  NO_TSAN_BATCH_SOURCES\n"):
            assert s.count(marker) >= 1
            s = s.replace(marker, marker + "".join("    " + p + "\n" for p in new if p), 1)
        cm.write_text(s, encoding="utf-8")
    current = cases()
    names = sorted(sum(current.values(), []))
    assert names == sorted(sum(baseline.values(), []))
    grouping = {}
    for key, original in files.items():
        parts = sorted({original, light[key]})
        assert sorted(sum((current[p] for p in parts), [])) == sorted(baseline[original])
        grouping[key] = {p: len(current[p]) for p in parts}
    print("GROUPS", grouping)
    run("cmake", "--preset", PRESET)
    targets = run("ninja", "-t", "targets", "all", cwd=BUILD).replace("\\", "/")
    active = {line.split(": ")[0] for line in targets.splitlines()
              if line.startswith(PREFIX) and line.split(": ")[0].endswith((".o", ".obj"))}
    assert sum(x.startswith(HARNESS) for x in active) >= len(current)
    assert TARGET in targets
    source_lines = {p.name: len(p.read_bytes().splitlines()) for p in TEST.iterdir()
                    if p.suffix in (".cpp", ".hpp") or p.name == "CMakeLists.txt"}
    result = dict(kind=kind, number=number, preset=PRESET, jobs=JOBS, groups=grouping,
                  lines=sum(source_lines.values()),
                  cases=len(names), digest=hashlib.sha256("\n".join(names).encode()).hexdigest())
    with tempfile.TemporaryDirectory() as cache:
        result["full"] = measured(active, "full", cache)
        result["warm"] = measured(active, "warm", cache)
    affected = impact(active)
    print("DEPENDENCIES", sorted(affected))
    with tempfile.TemporaryDirectory() as cache:
        result["header"] = measured(affected, "header", cache)
    for key in files:
        for side, target in [("light", light[key]), ("rest", files[key])]:
            if side == "rest" and target == light[key]:
                continue
            item = {x for x in active if x.startswith(HARNESS) and Path(x).stem == target}
            assert len(item) == 1, item
            label = key + "_" + side
            with tempfile.TemporaryDirectory() as cache:
                result[label] = measured(item, label, cache)
    result["test_s"], result["batches"] = check_launch()
    for phase, value in result.items():
        if isinstance(value, dict) and "ms" in value:
            print("LAUNCH_PHASE", json.dumps([number, phase, value]))
    print("LAUNCH_RESULT", json.dumps({k: v for k, v in result.items()
                                      if not isinstance(v, dict) or "ms" not in v}))


def main():
    if os.getenv("GITHUB_ACTIONS") != "true" or os.getenv("GITHUB_HEAD_REF") != "ci/profile-release-rebuilds":
        raise RuntimeError("requires the disposable measurement checkout")
    paths = list(TEST.glob("*.cpp")) + list(TEST.glob("*.hpp")) + [TEST / "CMakeLists.txt"]
    original = {p: p.read_bytes() for p in paths}
    existing = set(TEST.iterdir())
    baseline = cases()
    for number, kind in enumerate("HAAH", 1):
        print("LAUNCH_BEGIN", number, kind)
        try:
            trial(kind, number, baseline)
        finally:
            for p in set(TEST.iterdir()) - existing:
                if p.suffix in (".cpp", ".hpp"):
                    p.unlink()
            for p, data in original.items():
                if p.read_bytes() != data:
                    p.write_bytes(data)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as scratch:
        os.environ["CCACHE_DIR"] = scratch
        main()
