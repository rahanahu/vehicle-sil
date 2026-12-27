"""One-off Release build probe for a disposable CI checkout."""

import json
import math
import os
import re
import subprocess
import sys
import tempfile
import time
from collections import Counter
from pathlib import Path


def report_tests(build: Path) -> None:
    """Report elapsed test-seconds, which overlap under parallel CTest."""
    temporary = build / "Testing" / "Temporary"
    log = temporary / "LastTest.log"
    costs = temporary / "CTestCostData.txt"
    rows: list[tuple[float, str]] = []
    source = log.name
    try:
        with log.open(encoding="utf-8", errors="replace") as lines:
            name = None
            for line in lines:
                if match := re.match(r"^\s*\d+/\s*\d+\s+Testing:\s+(.+)", line):
                    name = match[1]
                elif name and (match := re.match(r"^\s*Test time\s*=\s*([\d.]+) sec", line)):
                    try:
                        seconds = float(match[1])
                    except ValueError:
                        continue
                    if math.isfinite(seconds):
                        rows.append((seconds, name))
                    name = None
    except OSError:
        pass

    if not rows:
        # CTest stores historical mean costs, not necessarily the latest run.
        source = f"{costs.name}, estimated from historical means"
        try:
            with costs.open(encoding="utf-8", errors="replace") as lines:
                for line in lines:
                    if line.strip() == "---":
                        break
                    try:
                        name, count, raw = line.rsplit(maxsplit=2)
                        seconds = float(raw)
                        if int(count) > 0 and math.isfinite(seconds) and seconds >= 0:
                            rows.append((seconds, name))
                    except ValueError:
                        continue
        except OSError:
            pass

    if not rows:
        print("CTest: no timings available")
        return
    total = sum(seconds for seconds, _ in rows)
    print(f"CTest ({source}): {len(rows)} tests, {total:.2f} test-seconds (not wall time)")
    for seconds, name in sorted(rows, reverse=True)[:10]:
        print(f"  {seconds:8.2f}s  {name[:150]}")


def timings(build):
    rows = {}
    for line in (build / ".ninja_log").read_text(encoding="utf-8", errors="replace").splitlines():
        if line and not line.startswith("#"):
            start, end, stamp, name, *_ = line.split("\t")
            rows[name.replace("\\", "/")] = (int(start), int(end), stamp)
    return rows


def dependencies(build):
    watched = ("participant_runtime.hpp", "simulation_controller.hpp", "hub.hpp",
               "executable.hpp", "simulation.hpp")
    result = {name: set() for name in watched}
    output = subprocess.check_output(["ninja", "-t", "deps"], cwd=build)
    obj = None
    for line in output.decode(errors="replace").replace("\\", "/").splitlines():
        if ": #deps " in line:
            obj = line.split(": #deps ")[0] if "(VALID)" in line else None
        elif obj and "/vehicle_sil/" in line:
            name = line.rsplit("/", 1)[-1].strip()
            if name in result:
                result[name].add(obj)
    for name, objects in result.items():
        print("FANOUT", name, len(objects), Counter(obj.split("/")[0] for obj in objects))
    return result["participant_runtime.hpp"] | result["simulation_controller.hpp"]


def report(label, rows):
    print(label, "unique outputs", len(rows))
    for group in ("objects", "other"):
        selected = [(b - a, name) for name, (a, b, _) in rows.items()
                    if name.endswith((".obj", ".o")) == (group == "objects")]
        print(label, group, len(selected), "output-ms", sum(t for t, _ in selected))
        for duration, name in sorted(selected, reverse=True)[:12]:
            print(label, duration, name)


def main():
    build = Path("build", sys.argv[1]).resolve()
    print("PROBE", build.name, "cpus", os.cpu_count())
    report_tests(build)
    before = timings(build)
    report("BASE", before)
    expected = dependencies(build)
    headers = [Path("libs/core/include/vehicle_sil/core", name)
               for name in ("participant_runtime.hpp", "simulation_controller.hpp")]
    stamps = {p: p.stat() for p in headers}
    # Timestamp changes invalidate Ninja's dependents. Empty cache forces actual
    # compilation even though preprocessed source is unchanged. Never save it.
    with tempfile.TemporaryDirectory() as cache:
        env = dict(os.environ, CCACHE_DIR=cache)
        try:
            for path in headers:
                path.touch(exist_ok=True)
            start = time.monotonic()
            run = subprocess.run(["cmake", "--build", ".", "--parallel", str(os.cpu_count() or 4)],
                                 cwd=build, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
            print("REBUILD wall seconds", round(time.monotonic() - start, 3))
            if run.returncode:
                print(run.stdout[-2000:].decode(errors="replace"))
                run.check_returncode()
            subprocess.run(["ccache", "-s"], env=env, check=True)
        finally:
            for path, st in stamps.items():
                os.utime(path, ns=(st.st_atime_ns, st.st_mtime_ns))
    changed = {k: v for k, v in timings(build).items() if before.get(k) != v}
    report("REBUILD", changed)
    actual = {k for k in changed if k.endswith((".obj", ".o"))}
    print("MATCH", len(expected), len(actual), "extra", len(actual - expected),
          "missing", len(expected - actual))
    for name, (a, b, _) in sorted(changed.items()):
        print("EDGE", json.dumps([a, b, name]))


if __name__ == "__main__":
    main()
