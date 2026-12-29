#!/usr/bin/env python3
"""Offline checks for the MSYS2 CI channel. JSON goes to stdout, scalar results to GITHUB_OUTPUT."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tarfile

CONFIG = Path(__file__).resolve().parents[1] / ".github/msys2-ci.json"
CACHE_LIMIT_BYTES = 10_000_000_000
MIN_HEADROOM_BYTES = 200_000_000
# Shared by main CI and weekly seeding. MSYS2 and compiler grants are budgeted separately.
NON_CCACHE_RESERVES: tuple[tuple[str, tuple[str, ...], int], ...] = (
    ("node-modules", ("node-modules-",), 250_000_000),
    ("workbench-node-modules", ("workbench-node-modules-",), 180_000_000),
    ("consumer-fixtures", ("consumer-fixtures-",), 180_000_000),
    ("apt-pw", ("apt-pw-",), 150_000_000),
    ("apt-grpc", ("apt-grpc-",), 100_000_000),
    ("apt-linux-tools", ("apt-linux-tools-",), 60_000_000),
    ("grpc-src", ("grpc-src-",), 150_000_000),
    ("cmake-3.21.7", ("cmake-3.21.7-", "cmake-"), 50_000_000),
    ("setup-uv", ("setup-uv-",), 250_000_000),
)

PROFILES = ("release", "control")
ACTIVE_STATES = ("queued", "in_progress", "waiting", "requested", "pending")
HEX = r"[0-9a-f]{64}"
DIGEST = "sha256:" + HEX
PACKAGE = r"[A-Za-z0-9_+][A-Za-z0-9_+@.-]*"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def matches(pattern, value):
    return isinstance(value, str) and re.fullmatch(pattern, value) is not None


def integer(n, minimum=1):
    require(type(n) is int and n >= minimum, f"expected integer >= {minimum}")
    return n


def unique(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs), "duplicate JSON key")
    return result


def load(path):
    return json.loads(Path(path).read_bytes(), object_pairs_hook=unique)


def encode(obj):
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), allow_nan=False)


def sha(text):
    return hashlib.sha256(text.encode()).hexdigest()


def read_config(path=CONFIG):
    c = load(path)
    require(integer(c["schema"]) == 1 and set(c["profiles"]) == set(PROFILES), "invalid config")
    for key in ("publish_enabled", "schedule_enabled"):
        require(type(c[key]) is bool, f"invalid {key}")
    require(c["ci_source"] in ("cache", "ghcr"), "invalid CI source")
    require(c["registry"] == "ghcr.io/rahanahu/vehicle-sil-msys2-ci" and
            c["channel_tag"] == "current", "unexpected registry or channel")
    integer(c["recipe_version"])
    integer(c["retention_count"], 2)
    limit = integer(c["cache_limit_bytes"])
    margin = integer(c["cache_headroom_bytes"], MIN_HEADROOM_BYTES)
    require(limit <= CACHE_LIMIT_BYTES and integer(c["weekly_seed_cap_bytes"]) <= limit - margin,
            "invalid cache budget or weekly seed cap")
    for p in PROFILES:
        profile = c["profiles"][p]
        require(profile["msystem"] == "UCRT64" and profile["preset"] == f"windows-mingw-{p}",
                "invalid MSYS2 preset")
        packages = profile["packages"]
        require(isinstance(packages, list) and packages and len(set(packages)) == len(packages)
                and all(matches(PACKAGE, pkg) for pkg in packages), "invalid package list")
        for owner, package in (("release", "python-jsonschema"), ("control", "grpc")):
            require((f"mingw-w64-ucrt-x86_64-{package}" in packages) == (owner == p),
                    f"unexpected {package} selection for {p}")
    return c


def config_outputs(c):
    out = {k: c[k] for k in ("publish_enabled", "schedule_enabled", "ci_source", "registry",
                             "channel_tag", "recipe_version", "retention_count",
                             "cache_headroom_bytes", "cache_limit_bytes", "weekly_seed_cap_bytes")}
    for p in PROFILES:
        packages = " ".join(c["profiles"][p]["packages"])
        out[p + "_packages"] = packages
        out[p + "_pkg_hash"] = sha(packages)[:12]
        out[p + "_preset"] = c["profiles"][p]["preset"]
    return out


def normalize_packages(text, profile, recipe_version, msystem="UCRT64"):
    require(profile in PROFILES and msystem == "UCRT64", "invalid profile or MSYSTEM")
    packages = {}
    for line in text.splitlines():
        match = re.fullmatch(rf"({PACKAGE})[ \t]+([A-Za-z0-9_+.~:@-]+)", line)
        require(match, "malformed pacman -Q line")
        name, version = match.groups()
        require(name not in packages, f"duplicate package {name}")
        packages[name] = version
    require(packages, "empty pacman inventory")
    return dict(profile=profile, recipe_version=integer(recipe_version), msystem=msystem,
                packages=dict(sorted(packages.items())))


def compute_env_id(archives, recipe_version):
    require(set(archives) == set(PROFILES) and all(matches(HEX, a) for a in archives.values()),
            "expected release and control archive hashes")
    return sha(encode(dict(archives=archives, recipe_version=integer(recipe_version))))[:16]


def validate_generation(g):
    require(matches(r"[a-f0-9]{40}", g["source_sha"]), "invalid source SHA")
    for key in ("sequence", "run_id", "run_number", "run_attempt", "recipe_version"):
        integer(g[key])
    profiles = g["profiles"]
    require(isinstance(profiles, dict) and set(profiles) == set(PROFILES), "both profiles required")
    for p, entry in profiles.items():
        require(matches(DIGEST, entry["digest"]) and matches(HEX, entry["packages_hash"]),
                f"invalid {p} digest or package hash")
    archives = {p: profiles[p]["archive_sha256"] for p in PROFILES}
    require(g["env_id"] == compute_env_id(archives, g["recipe_version"]), "incorrect env_id")
    require(profiles["release"]["digest"] != profiles["control"]["digest"] and
            len(set(archives.values())) == 2, "profiles must be distinct")


def validate_manifest(m):
    require(integer(m["schema"]) == 1 and isinstance(m["history"], list), "invalid channel schema")
    validate_generation(m)
    seen = set()
    prev = m
    for g in m["history"]:
        validate_generation(g)
        require("history" not in g and matches(DIGEST, g["digest"]) and g["digest"] not in seen,
                "invalid history digest")
        require(g["sequence"] < prev["sequence"] and g["run_number"] < prev["run_number"],
                "unordered history")
        seen.add(g["digest"])
        prev = g
    return m


def inspect_channel(m):
    validate_manifest(m)
    out = {k: m[k] for k in ("sequence", "recipe_version", "env_id", "run_number")}
    for p in PROFILES:
        for key in ("digest", "archive_sha256", "packages_hash"):
            out[p + "_" + key] = m["profiles"][p][key]
    return out


def compare_channel(current, hashes, *, bootstrap=False, fetch_failed=False):
    require(not fetch_failed, "channel retrieval failed")
    require((current is None) == bootstrap, "missing current channel or bootstrap already completed")
    require(set(hashes) == set(PROFILES) and all(matches(HEX, h) for h in hashes.values()),
            "both package hashes required")
    if current is not None:
        validate_manifest(current)
    changes = {p + "_changed": bootstrap or current["profiles"][p]["packages_hash"] != hashes[p]
               for p in PROFILES}
    update = any(changes.values())
    return dict(**changes, needs_update=update,
                reason="bootstrap" if bootstrap else "packages_changed" if update else "unchanged")


def next_history(current, base_digest, retention):
    require(matches(DIGEST, base_digest), "invalid base digest")
    snapshot = {k: v for k, v in current.items() if k not in ("schema", "history")}
    snapshot["digest"] = base_digest
    return [snapshot, *current["history"]][:integer(retention, 2) - 1]


def build_channel_manifest(current, base_digest, profiles, recipe_version, run, retention_count,
                           *, bootstrap=False, rollback=False):
    require(bootstrap == (current is None) == (not base_digest), "invalid bootstrap base")
    history = []
    sequence = 1
    if not bootstrap:
        validate_manifest(current)
        require(run["run_number"] > current["run_number"], "stale run")
        history = next_history(current, base_digest, retention_count)
        sequence = current["sequence"] + 1
    if not rollback:
        sequence = max(sequence, run["run_number"])
    env_id = compute_env_id({p: profiles[p]["archive_sha256"] for p in PROFILES}, recipe_version)
    return validate_manifest(dict(schema=1, sequence=sequence, env_id=env_id, profiles=profiles,
                                  recipe_version=recipe_version, history=history, **run))


def plan_rollback(current, base_digest, target_digest, run, retention_count):
    validate_manifest(current)
    require(matches(DIGEST, target_digest), "invalid rollback digest")
    for g in current["history"]:
        if g["digest"] == target_digest:
            return build_channel_manifest(current, base_digest, g["profiles"], g["recipe_version"],
                                          run, retention_count, rollback=True)
    raise ValueError("rollback target outside retained history")


def validate_publish_guard(live, live_digest, base_digest, base_sequence, candidate, *, bootstrap=False):
    validate_manifest(candidate)
    integer(base_sequence, 0)
    require(candidate["sequence"] > base_sequence, "non-increasing sequence")
    if bootstrap:
        require(live is None and not live_digest and not base_digest and base_sequence == 0
                and not candidate["history"], "bootstrap requires absent channel")
        return
    require(matches(DIGEST, base_digest) and live_digest == base_digest, "channel digest changed")
    require(live is not None and validate_manifest(live)["sequence"] == base_sequence,
            "missing or changed channel")
    require(candidate["run_number"] > live["run_number"], "stale run")
    history = candidate["history"]
    require(history and history == next_history(live, live_digest, len(history) + 1),
            "candidate does not extend live channel")


def runs_idle(response):
    """Require affirmative evidence of zero runs, including the API's count and list."""
    return (isinstance(response, dict) and type(response.get("total_count")) is int
            and response["total_count"] == 0 and response.get("workflow_runs") == [])


def dynamic_cache_reserve(rows):
    """Reserve the same missing main caches even when main CI cannot grant any uploads."""
    main_keys = [row["key"] for row in rows if row["ref"] == "refs/heads/main"]
    missing = {name: size for name, prefixes, size in NON_CCACHE_RESERVES
               if not any(key.startswith(prefixes) for key in main_keys)}
    return sum(missing.values()), tuple(missing)


def check_cache_budget(caches, usage, candidate_bytes, config, **runs_by_state):
    """Accept a single aggregated response or gh api --paginate --slurp pages."""
    try:
        pages = caches if isinstance(caches, list) else [caches]
        rows = [row for page in pages for row in page["actions_caches"]]
        count = integer(usage["active_caches_count"], 0)
        require(pages and all(integer(page["total_count"], 0) == count and
                              isinstance(page["actions_caches"], list) for page in pages)
                and len(rows) == count == len({integer(row["id"]) for row in rows}),
                "incomplete cache list")
        used = sum(integer(row["size_in_bytes"]) for row in rows)
        require(used == integer(usage["active_caches_size_in_bytes"], 0), "inconsistent usage")
        if config["publish_enabled"]:
            for state in ACTIVE_STATES:
                if not runs_idle(runs_by_state.get(state)):
                    return dict(allow_seed=False, reason="main_ci_busy_or_unknown")
        require(all(isinstance(row[field], str) and row[field].strip()
                    for row in rows for field in ("key", "ref")), "invalid cache key or ref")
        reserve, _ = dynamic_cache_reserve(rows)
        projected = used + reserve + integer(candidate_bytes)
        reason = "ok"
        if candidate_bytes > integer(config["weekly_seed_cap_bytes"]):
            reason = "weekly_seed_cap"
        elif projected > config["cache_limit_bytes"] - config["cache_headroom_bytes"]:
            reason = "capacity"
        return dict(allow_seed=reason == "ok", projected_bytes=projected, dynamic_reserve_bytes=reserve, reason=reason)
    except (KeyError, TypeError, ValueError):
        return dict(allow_seed=False, reason="invalid_cache_data")


def check_member(member):
    parts = member.name.casefold().split("/")
    require(parts[0] == "msys64" and (member.isdir() or (member.isfile() and len(parts) > 1))
            and not member.linkname and not member.issparse(), f"unsafe tar entry {member.name!r}")
    forbidden = {".git", ".git-credentials", ".gitconfig", ".ssh", ".gnupg", ".aws", ".azure",
                 ".docker", ".netrc", "_netrc", ".npmrc", ".pypirc", ".env",
                 "id_rsa", "id_ed25519", "private-keys-v1.d",
                 ".bash_history", ".kube", ".authinfo", ".gitcookies", ".wget-hsts"}
    for part in parts:
        require(part and part == part.rstrip(" .") and not re.search(r'[\\:\x00-\x1f\x7f<>"|?*]', part)
                and not matches(r"(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?", part)
                and part not in forbidden, f"unsafe archive path {member.name!r}")
    path = "/".join(parts[1:]) + "/"
    # Package trees include documentation and modules named "credentials".
    if parts[-1] in ("credentials", "credentials.json", "hosts.yml"):
        require(path.startswith(("usr/share/", "usr/lib/", "ucrt64/share/", "ucrt64/lib/")),
                f"unexpected credential file {member.name!r}")
    require(not path.startswith(("dev/", "etc/mtab/", "home/", "users/", "root/", "tmp/", "var/tmp/", "var/cache/pacman/pkg/",
                                 "etc/pacman.d/gnupg/")), f"private or temporary data {member.name!r}")


class StrictMember(tarfile.TarInfo):
    @classmethod
    def fromtarfile(cls, archive):
        # tarfile otherwise treats a bad checksum after a valid member like an end marker.
        try:
            return super().fromtarfile(archive)
        except tarfile.InvalidHeaderError as error:
            raise ValueError("corrupt tar header") from error


def check_tar(stream):
    seen = set()
    files = 0
    with tarfile.open(fileobj=stream, mode="r|", tarinfo=StrictMember) as archive:
        for member in archive:
            check_member(member)
            name = member.name.casefold()
            require(name not in seen, f"duplicate archive member {name!r}")
            seen.add(name)
            files += member.isfile()
        require(files and archive.fileobj.tell() == archive.offset + 512, "empty or truncated tar")
        # Drain through the decoder to catch a truncated frame or appended archive.
        padding = 0
        while chunk := archive.fileobj.read(65536):
            require(not chunk.strip(b"\0"), "trailing tar data")
            padding += len(chunk)
        require(padding >= 512 and padding % 512 == 0, "missing tar terminator")


def verify_archive(path, expected):
    with Path(path).open("rb", buffering=0) as stream:
        require(matches(HEX, expected) and hashlib.file_digest(stream, "sha256").hexdigest() == expected,
                "archive SHA-256 mismatch")
        stream.seek(0)
        compressed = stream.read(4) == b"\x28\xb5\x2f\xfd"
        stream.seek(0)
        if not compressed:
            require(not str(path).endswith(".zst"), "expected zstd archive")
            check_tar(stream)
            return
        # Python 3.11 has no zstd decoder. Stream from the runner's zstd, without extracting.
        with subprocess.Popen(["zstd", "-dc"], stdin=stream, stdout=subprocess.PIPE) as decoder:
            with decoder.stdout:
                check_tar(decoder.stdout)
            require(decoder.wait() == 0, "zstd decompression failed")


def parser():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--config", type=Path, default=CONFIG)
    commands = cli.add_subparsers(dest="command", required=True)
    commands.add_parser("read-config", help="validate configuration and emit package keys")
    norm = commands.add_parser("normalize-packages", help="hash the complete pacman -Q inventory")
    norm.add_argument("--input", type=Path, required=True)
    norm.add_argument("--profile", choices=PROFILES, required=True)
    norm.add_argument("--recipe-version", type=int)
    norm.add_argument("--output", type=Path, help="write canonical inventory JSON")
    norm.add_argument("--expected-packages-hash")
    inspect = commands.add_parser("inspect-channel", help="validate and export pinned channel fields")
    inspect.add_argument("--current-manifest", required=True)
    compare = commands.add_parser("compare-channel", help="compare inventories, not tar bytes")
    compare.add_argument("--fetch-failed", action="store_true")
    env = commands.add_parser("compute-env-id", help="compute the combined ccache namespace")
    env.add_argument("--recipe-version", type=int)
    verify = commands.add_parser("verify-archive", help="validate tar or tar.zst before extraction")
    verify.add_argument("--archive", type=Path, required=True)
    verify.add_argument("--expected-sha256", required=True)
    budget = commands.add_parser("check-cache-budget", help="check all cache pages against usage")
    budget.add_argument("--caches", required=True)
    budget.add_argument("--usage", required=True)
    budget.add_argument("--candidate-bytes", type=int, required=True, help="sum of both compressed cache sizes")
    for state in ACTIVE_STATES:
        budget.add_argument("--" + state.replace("_", "-"), help=f"main CI {state} runs API response")
    build = commands.add_parser("build-channel-manifest", help="assemble a verified profile pair")
    rollback = commands.add_parser("plan-rollback", help="promote a retained pair as a new generation")
    rollback.add_argument("--target-digest", required=True)
    for cmd in (build, rollback):
        cmd.add_argument("--output", type=Path, required=True)
        cmd.add_argument("--source-sha", required=True)
        for key in ("run-id", "run-attempt", "run-number"):
            cmd.add_argument("--" + key, type=int, required=True)
    for cmd in (compare, build, rollback):
        cmd.add_argument("--current-manifest", required=cmd is rollback)
    for p in PROFILES:
        for cmd in (compare, build):
            cmd.add_argument(f"--{p}-packages-hash", required=True)
        for cmd in (env, build):
            cmd.add_argument(f"--{p}-archive-sha256", required=True)
        build.add_argument(f"--{p}-digest", required=True)
    guard = commands.add_parser("validate-publish-guard", help="reject stale, incomplete or racing updates")
    guard.add_argument("--base-sequence", type=int, required=True)
    guard.add_argument("--live-manifest")
    guard.add_argument("--live-digest", default="")
    guard.add_argument("--candidate-manifest", required=True)
    for cmd in (guard, build, rollback):
        cmd.add_argument("--base-digest", default="")
    for cmd in (guard, build, compare):
        cmd.add_argument("--bootstrap", action="store_true", help="require an absent channel")
    return cli


def execute(args):
    c = read_config(args.config)
    recipe = getattr(args, "recipe_version", None)
    if recipe is None:
        recipe = c["recipe_version"]

    def pair(field):
        return {p: getattr(args, p + "_" + field) for p in PROFILES}

    cmd = args.command
    if cmd == "read-config":
        return config_outputs(c)
    if cmd == "normalize-packages":
        inventory = normalize_packages(args.input.read_text(encoding="utf-8"), args.profile, recipe)
        packages_hash = sha(encode(inventory))
        if args.expected_packages_hash is not None:
            require(packages_hash == args.expected_packages_hash, "installed packages differ from channel")
        if args.output:
            args.output.write_bytes(encode(inventory).encode())
        return {"packages_hash": packages_hash}
    if cmd == "compute-env-id":
        return {"env_id": compute_env_id(pair("archive_sha256"), recipe)}
    if cmd == "verify-archive":
        verify_archive(args.archive, args.expected_sha256)
        return {"verified": True}
    if cmd == "check-cache-budget":
        try:
            runs = {}
            if c["publish_enabled"]:
                runs = {k: load(getattr(args, k)) for k in ACTIVE_STATES if getattr(args, k)}
            return check_cache_budget(load(args.caches), load(args.usage), args.candidate_bytes, c, **runs)
        except (ValueError, OSError):
            return dict(allow_seed=False, reason="unreadable_cache_data")
    if cmd == "validate-publish-guard":
        live = load(args.live_manifest) if args.live_manifest else None
        validate_publish_guard(live, args.live_digest, args.base_digest, args.base_sequence,
                               load(args.candidate_manifest), bootstrap=args.bootstrap)
        return {"publish_allowed": True}
    current = validate_manifest(load(args.current_manifest)) if args.current_manifest else None
    if cmd == "inspect-channel":
        return inspect_channel(current)
    if cmd == "compare-channel":
        return compare_channel(current, pair("packages_hash"), bootstrap=args.bootstrap,
                               fetch_failed=args.fetch_failed)
    run = dict(run_id=args.run_id, run_number=args.run_number, run_attempt=args.run_attempt,
               source_sha=args.source_sha)
    if cmd == "plan-rollback":
        manifest = plan_rollback(current, args.base_digest, args.target_digest, run, c["retention_count"])
    else:
        profiles = {p: {k: getattr(args, p + "_" + k)
                        for k in ("digest", "archive_sha256", "packages_hash")} for p in PROFILES}
        manifest = build_channel_manifest(current, args.base_digest, profiles, recipe, run,
                                          c["retention_count"], bootstrap=args.bootstrap)
    args.output.write_bytes(encode(manifest).encode())
    return inspect_channel(manifest)


def main():
    args = parser().parse_args()
    try:
        result = execute(args)
        print(encode(result))
        if output := os.environ.get("GITHUB_OUTPUT"):
            with open(output, "a", encoding="utf-8") as stream:
                for key, value in result.items():
                    print(f"{key}={value if isinstance(value, str) else encode(value)}", file=stream)
    except (KeyError, TypeError, ValueError, OSError, tarfile.TarError, EOFError) as error:
        sys.exit(f"MSYS2 {args.command}: {error}")


if __name__ == "__main__":
    main()
