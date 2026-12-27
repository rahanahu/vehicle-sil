"""Compare runner test layouts on one disposable Release runner per platform."""

import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
import traceback


def lean(root: Path) -> None:
    src = root / "libs" / "runner" / "src"
    header = src / "run_participants.hpp"
    impl = src / "run_participants.cpp"
    h = header.read_text(encoding="utf-8")
    c = impl.read_text(encoding="utf-8")
    controller = '#include "vehicle_sil/core/simulation_controller.hpp"\n'
    runtime = '#include "vehicle_sil/core/participant_runtime.hpp"\n'
    namespace = "namespace vehicle_sil::runner::detail {\n"
    forward = "namespace vehicle_sil {\nclass SimulationController;\n} // namespace vehicle_sil\n\n"
    if forward in h and controller not in h and controller in c:
        return
    if h.count(controller) != 1 or h.count(namespace) != 1 or c.count(runtime) != 1 or controller in c:
        raise ValueError("Unexpected run_participants include layout")
    h = h.replace(controller, "").replace(namespace, forward + namespace)
    if "#include <optional>\n" not in h:
        h = h.replace("#include <mutex>\n", "#include <mutex>\n#include <optional>\n")
    c = c.replace(runtime, runtime + controller)
    impl.write_text(c, encoding="utf-8")
    header.write_text(h, encoding="utf-8")


from collections import Counter


def split(root: Path, lean: bool) -> list[str]:
    src = root / "tests/runner/test_run.cpp"
    original = src.read_text(encoding="utf-8")
    lines = original.splitlines(keepends=True)
    def section(start, stop):
        return "".join(lines[start - 1:stop - 1])

    # Ranges are half-open, line numbers of da082fb0. Preserve every test body.
    groups = {
        "test_run_assessment.cpp": [(845, 1341), (1455, 1610), (1648, 2371), (2965, 2989)],
        "test_run_timeline.cpp": [(356, 845), (2989, 3531)],
        "test_run_catalog.cpp": [(3531, 4187)],
        "test_run_initial_staging.cpp": [(4187, 4994)],
        "test_run_optional_exit.cpp": [(4994, 5664)],
    }
    preamble = section(1, 97)
    directory = section(97, 117) + "} // namespace\n\n"
    assert directory.startswith("namespace {") and directory.count("StartBoundaryDirectory") == 3
    lean_preamble = "".join(
        lines[i - 1] for i in [1, 6, 7, 9, 11, 13, 14, 15, 17, 27, 28]
    ) + "\n#include <stdexcept>\n#include <utility>\n" + section(43, 65) + section(87, 97)
    assert '#include "run_connection.hpp"' in lean_preamble and '#include <algorithm>' in lean_preamble
    if lean:
        # run_support.hpp directly imports both runtime headers, and its SIL Kit
        # utilities import them again. Keep only the fixture declarations/bodies.
        support = (src.parent / "run_support.hpp").read_text(encoding="utf-8")
        namespace = "namespace vehicle_sil::runner::test::run_support {"
        fixtures = support[support.index(namespace):]
        first = fixtures.index("inline ParticipantRun participant(")
        narrow = src.parent / "assessment_fixtures.hpp"
        assert not narrow.exists()
        narrow.write_text(
            lines[0] + '\n#pragma once\n\n#include "launch_test_util.hpp"\n'
            '#include "vehicle_sil/config/detail/check_words.hpp"\n#include "vehicle_sil/runner/run_outcome.hpp"\n#include <utility>\n\n'
            + fixtures[:first] + '} // namespace vehicle_sil::runner::test::run_support\n\n'
            '#if __has_include("runner_factories.hpp")\n#include "runner_factories.hpp"\n'
            '#else\n' + namespace + '\n' + fixtures[first:].rstrip() + '\n#endif\n',
            encoding="utf-8",
        )
        lean_preamble = lean_preamble.replace('"run_support.hpp"', '"assessment_fixtures.hpp"')
    result = {}
    moved = set()
    for name, spans in groups.items():
        body = ""
        for a, b in spans:
            part = section(a, b)
            assert part.startswith(("TEST_CASE(", "namespace {")) and part.endswith("}\n\n")
            assert moved.isdisjoint(range(a, b))
            moved.update(range(a, b))
            body += part
        intro = lean_preamble if lean and name == "test_run_assessment.cpp" else preamble
        if "StartBoundaryDirectory" in body:
            intro += directory
        result[name] = intro + body.rstrip() + "\n"
    result[src.name] = "".join(line for i, line in enumerate(lines, 1) if i not in moved)
    def cases(s):
        return Counter(re.findall(r"^TEST_CASE\([^\n]+", s, re.M))
    assert cases(original) and cases(original) == cases("".join(result.values()))
    assert all(cases(s) for s in result.values())
    assert all(not (src.parent / name).exists() for name in groups)
    for name, content in result.items():
        (src.parent / name).write_text(content, encoding="utf-8")
    return list(groups)


def extract(root: Path) -> list[str]:
    folder = root / "tests" / "runner"
    source = (folder / "run_support.hpp").read_text(encoding="utf-8")
    ns = "namespace vehicle_sil::runner::test::run_support"
    prefix, funcs = source.split("inline ParticipantRun participant(", 1)
    funcs = "inline ParticipantRun participant(" + funcs.split("} // " + ns)[0]
    matches = list(re.finditer(r"^inline ([^\n]+)\n(\{\n.*?^\})", funcs, re.M | re.S))
    if len(matches) != 6 or funcs.count("inline ") != len(matches):
        raise ValueError("Unexpected run_support.hpp test factories")
    license_line = "// SPDX-License-Identifier: MIT\n\n"
    end = "\n} // " + ns + "\n"
    decls = license_line + '#pragma once\n\n#include "vehicle_sil/runner/run_outcome.hpp"\n#include <cstddef>\n\n'
    decls += ns + " {\n\n"
    impl = license_line + '#include "runner_factories.hpp"\n#include <utility>\n\n'
    impl += ns + " {\n\nusing vehicle_sil::process::ExitStatus;\n\n"
    for match in matches:
        decls += match[1] + ";\n"
        impl += match[1].replace("bool required = true", "bool required") + "\n" + match[2] + "\n\n"
    # Preserve all transitive test includes, but keep them out of the new translation unit.
    wrapper = prefix.rstrip() + "\n" + end + '\n#include "runner_factories.hpp"\n'
    generated = {"runner_factories.hpp": decls + end,
                 "runner_factories.cpp": impl.rstrip() + "\n" + end,
                 "runner_run_support.hpp": wrapper}
    old = '#include "run_support.hpp"'
    new = '#include "runner_run_support.hpp"'
    edits = {}
    for path in folder.glob("*.cpp"):
        text = path.read_text(encoding="utf-8")
        if old in text:
            edits[path] = text.replace(old, new)
    if not edits and not (folder / "runner_factories.cpp").exists():
        raise ValueError("No runner test includes run_support.hpp")
    for name, text in generated.items():
        (folder / name).write_text(text, encoding="utf-8")
    for path, text in edits.items():
        path.write_text(text, encoding="utf-8")
    return ["runner_factories.cpp"]


ROOT = Path.cwd()
TEST = ROOT / "tests/runner"
PRESET = sys.argv[1]
BUILD = ROOT / "build" / PRESET
TARGET = "vehicle_sil_runner_tests"
PREFIX = "tests/runner/CMakeFiles/" + TARGET + ".dir/"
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


def measured(names, label):
    before = objects()
    # Invalidate only generated target objects. Production prerequisites are warm.
    for name in names:
        file = (BUILD / name).resolve()
        if not file.is_relative_to((BUILD / PREFIX).resolve()) or file.suffix not in (".o", ".obj", ".gch"):
            raise ValueError(name)
        file.unlink(missing_ok=True)
    with tempfile.TemporaryDirectory() as cache:
        start = time.monotonic()
        run("ninja", "-j", JOBS, TARGET, cwd=BUILD, env=dict(os.environ, CCACHE_DIR=cache))
        wall = round(time.monotonic() - start, 3)
    changed = {k[len(PREFIX):]: b - a for k, (a, b, t) in objects().items() if before.get(k) != (a, b, t)}
    if not changed or any(k[len(PREFIX):] not in changed for k in names):
        raise RuntimeError((label, names, changed))
    print(label, wall, changed)
    return dict(seconds=wall, ms=changed)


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
    return {f.name: CASE.findall(f.read_text(encoding="utf-8")) for f in TEST.glob("*.cpp")}


def size():
    return sum(len(p.read_bytes().splitlines()) for p in TEST.iterdir()
               if p.suffix in (".cpp", ".hpp") or p.name == "CMakeLists.txt")


def trial(kind, baseline, original_size):
    extra = []
    if kind in "CDEF":
        lean(ROOT)
    if kind in "BDEF":
        extra = split(ROOT, kind in "DEF")
    helpers = extract(ROOT) if kind in "EF" else []
    cm = TEST / "CMakeLists.txt"
    s = cm.read_text(encoding="utf-8")
    if extra:
        for marker in ("  SOURCES\n", "  NO_TSAN_BATCH_SOURCES\n"):
            s = s.replace(marker, marker + "".join("    " + p + "\n" for p in extra), 1)
    if helpers:
        s += "\ntarget_sources(" + TARGET + " PRIVATE " + " ".join(helpers) + ")\n"
    if kind == "F":
        s += """
target_precompile_headers(vehicle_sil_runner_tests PRIVATE
  <algorithm> <atomic> <chrono> <condition_variable> <filesystem> <fstream>
  <functional> <future> <map> <memory> <mutex> <optional> <sstream> <string>
  <thread> <utility> <vector>)
"""
    cm.write_text(s, encoding="utf-8")
    current = cases()
    names = sorted(sum(current.values(), []))
    assert names == sorted(sum(baseline.values(), []))
    edit = "test_run_assessment.cpp" if extra else "test_run.cpp"
    moved = current[edit][0] if extra else None
    print("LAYOUT", kind, extra, helpers, edit, moved)
    run("cmake", "--preset", PRESET)
    # Warm dependencies and identify active outputs even after a layout change.
    run("ninja", "-j", JOBS, "vehicle_sil_runner", cwd=BUILD)
    targets = run("ninja", "-t", "targets", "all", cwd=BUILD).replace("\\", "/")
    active = {line.split(": ")[0] for line in targets.splitlines()
              if line.startswith(PREFIX) and line.split(": ")[0].endswith((".o", ".obj", ".gch"))}
    assert len(active) >= 11 + len(extra) + len(helpers)
    result = dict(kind=kind, preset=PRESET, jobs=JOBS, line_delta=size()-original_size,
                  cases=len(names), digest=hashlib.sha256("\n".join(names).encode()).hexdigest(),
                  edit=edit, moved=moved, split=extra, helper=helpers)
    result["full"] = measured(active, "full")
    affected = impact(active)
    result["header"] = measured(affected, "header")
    for key, source in [("single", edit), ("remaining", "test_run.cpp")]:
        item = {x for x in active if Path(x).stem == source}
        assert len(item) == 1, item
        result[key] = measured(item, key) if key == "single" or source != edit else result["single"]
    start = time.monotonic()
    output = run("ctest", "--test-dir", str(BUILD / "tests/runner"), "-R", r"^launch\.",
                 "-j", JOBS, "--no-tests=error", "--output-on-failure")
    result["test_s"] = round(time.monotonic()-start, 3)
    print(output[-600:])
    print("LAYOUT_RESULT", json.dumps(result))


def main():
    if os.getenv("GITHUB_ACTIONS") != "true" or os.getenv("GITHUB_HEAD_REF") != "ci/profile-release-rebuilds":
        raise RuntimeError("requires the disposable measurement checkout")
    paths = list(TEST.glob("*.cpp")) + list(TEST.glob("*.hpp")) + [TEST / "CMakeLists.txt"]
    paths += [ROOT / ("libs/runner/src/run_participants." + ext) for ext in ("cpp", "hpp")]
    original = {p: p.read_bytes() for p in paths}
    existing = set(TEST.iterdir())
    baseline, original_size = cases(), size()
    failed = []
    for kind in "ABCDEF":
        try:
            print("LAYOUT_BEGIN", kind)
            trial(kind, baseline, original_size)
        except Exception:
            traceback.print_exc()
            failed.append(kind)
        finally:
            for p in set(TEST.iterdir()) - existing:
                if p.suffix in (".cpp", ".hpp"):
                    p.unlink()
            for p, data in original.items():
                if p.read_bytes() != data:
                    p.write_bytes(data)
    print("LAYOUT_FAILED", failed)
    if failed:
        raise SystemExit(1)


if __name__ == "__main__":
    main()
