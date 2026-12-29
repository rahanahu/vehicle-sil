#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Manage per-preset compiler snapshots. Registry reads are optional in CI."""

import argparse
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tarfile
import tempfile
import time

from ci_cache_policy import PRESET_SPECS, compute_threshold, read_ccache_stats, run_ccache_prune
from ci_ccache_archive import pack_archive, sha256, verify_archive
from ci_msys2 import DIGEST, HEX, encode, integer, load, matches, require, unique

CONFIG = Path(__file__).resolve().parents[1] / ".github/ccache-ci.json"
REPO = "rahanahu/vehicle-sil"
MAIN = "refs/heads/main"
ARCHIVE = "ccache.tar.zst"
CHANNEL = "channel.json"
FORMAT_EPOCH = 1
ERRORS = (OSError, subprocess.SubprocessError, ValueError, TypeError, KeyError, IndexError,
          tarfile.TarError, EOFError, RecursionError, OverflowError)


def read_config(path=CONFIG):
    c = load(path)
    require(set(c) == {"schema", "ccache_source", "publish_enabled", "publish_epoch", "registry",
                       "channel_tag", "retention_count", "refresh_age_days"}, "unexpected config keys")
    require(integer(c["schema"]) == 1 and type(c["publish_enabled"]) is bool
            and c["ccache_source"] in ("cache", "ghcr"), "invalid ccache settings")
    require(c["registry"] == f"ghcr.io/{REPO}-ccache-ci" and c["channel_tag"] == "current",
            "unexpected registry or channel")
    integer(c["publish_epoch"])
    integer(c["retention_count"], 2)
    integer(c["refresh_age_days"])
    return c


def validate_compat(identity):
    preset = identity["preset"]
    windows = PRESET_SPECS[preset][1]
    keys = {"preset", "os", "arch", "compiler_hash", "ccache_major_minor", "format_epoch"}
    if windows:
        keys.update(("msys2_source", "msys2_env_id_or_pkg_hash"))
        source = identity["msys2_source"]
        require(source in ("cache", "ghcr") and matches(
            r"[0-9a-f]{16}" if source == "ghcr" else r"[0-9a-f]{12}",
            identity["msys2_env_id_or_pkg_hash"]), "invalid Windows environment")
    require(set(identity) == keys and identity["os"] == ("Windows" if windows else "Linux")
            and identity["arch"] in ("X64", "ARM64")
            and matches(r"[a-f0-9]{12}", identity["compiler_hash"])
            and matches(r"[0-9]+\.[0-9]+", identity["ccache_major_minor"]), "invalid compatibility tuple")
    integer(identity["format_epoch"])
    return identity


def runner_identity():
    env = os.environ
    version = subprocess.check_output(["ccache", "--version"], text=True).splitlines()[0]
    match = re.search(r"\b(\d+\.\d+)", version)
    require(match, "cannot identify ccache")
    identity = dict(preset=env["CCACHE_PRESET"], os=env["RUNNER_OS"], arch=env["RUNNER_ARCH"],
                    compiler_hash=env["COMPILER_HASH"], ccache_major_minor=match[1], format_epoch=FORMAT_EPOCH)
    if identity["os"] == "Windows":
        source = env["MSYS2_SOURCE"]
        actual = env["MSYS2_ID"]
        if source == "ghcr":
            require(actual == env["ADOPTED_ID"], "unadopted MSYS2 pair")
        identity.update(msys2_source=source, msys2_env_id_or_pkg_hash=actual)
    return validate_compat(identity)


def check_compat(entry, identity):
    return validate_compat(entry["compat"]) == validate_compat(identity)


def timestamp(value):
    require(matches(r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ", value), "invalid publication time")
    return datetime.fromisoformat(value)


def decide_upload(config, *, ref, ctest_filter, identity, cacheable, misses, measured_zstd_bytes,
                  entry=None, status="ok", now=None):
    cap = PRESET_SPECS[identity["preset"]][0]
    if (ref != MAIN or ctest_filter != "" or status not in ("ok", "missing", "unknown")
            or type(cacheable) is not int or type(misses) is not int or cacheable <= 0
            or not 0 <= misses <= cacheable or type(measured_zstd_bytes) is not int
            or not 0 < measured_zstd_bytes <= cap):
        return False
    if misses >= compute_threshold(cacheable):
        return True
    if status == "unknown":
        return False
    return (entry is None or not check_compat(entry, identity)
            or (now or datetime.now(timezone.utc)) - timestamp(entry["published_at"])
            >= timedelta(days=config["refresh_age_days"]))


def validate_entry(preset, entry, *, staged=True):
    fields = {"archive_sha256", "size_bytes", "compat", "cpp_hash", "source_sha", "source_run_id",
              "source_run_number", "run_attempt", "publish_epoch"}
    if staged:
        fields.update(("digest", "published_at"))
        require(matches(DIGEST, entry["digest"]), "invalid snapshot digest")
        timestamp(entry["published_at"])
    require(set(entry) == fields and validate_compat(entry["compat"])["preset"] == preset
            and matches(HEX, entry["archive_sha256"]) and matches(r"[0-9a-f]{16}", entry["cpp_hash"])
            and matches(r"[0-9a-f]{40}", entry["source_sha"])
            and integer(entry["size_bytes"]) <= PRESET_SPECS[preset][0]
            and integer(entry["run_attempt"]) == 1, "invalid snapshot metadata")
    for key in ("source_run_id", "source_run_number", "publish_epoch"):
        integer(entry[key])
    return entry


def inspect_channel(channel):
    require(set(channel) == {"schema", "sequence", "source_run_number", "publish_epoch", "presets", "history"}
            and integer(channel["schema"]) == 1 and isinstance(channel["history"], list), "invalid channel")
    sequence = integer(channel["sequence"])
    high = integer(channel["source_run_number"])
    epoch = integer(channel["publish_epoch"])
    presets = channel["presets"]
    require(isinstance(presets, dict) and presets, "empty channel")
    for preset, entry in presets.items():
        validate_entry(preset, entry)
        require(entry["source_run_number"] <= high and entry["publish_epoch"] == epoch,
                "inconsistent run or epoch")
    seen = set()
    for item in channel["history"]:
        require(set(item) == {"digest", "sequence", "source_run_number"}
                and matches(DIGEST, item["digest"]) and item["digest"] not in seen
                and integer(item["sequence"]) == sequence - 1
                and integer(item["source_run_number"]) <= high, "invalid channel history")
        seen.add(item["digest"])
        sequence, high = item["sequence"], item["source_run_number"]
    return channel


def generation(config, current, base_digest, presets, high):
    history = []
    if current is not None:
        inspect_channel(current)
        require(current["publish_epoch"] == config["publish_epoch"] and matches(DIGEST, base_digest),
                "invalid base epoch or digest")
        history = [dict(digest=base_digest, sequence=current["sequence"],
                        source_run_number=current["source_run_number"]), *current["history"]]
    else:
        require(not base_digest, "unexpected bootstrap digest")
    return inspect_channel(dict(schema=1, sequence=current["sequence"] + 1 if current else 1,
                                publish_epoch=config["publish_epoch"], source_run_number=high, presets=presets,
                                history=history[:config["retention_count"] - 1]))


def build_channel_manifest(config, current, base_digest, batch):
    require(isinstance(batch, dict) and batch, "empty candidate batch")
    runs = {(e["source_run_number"], e["source_run_id"], e["source_sha"]) for e in batch.values()}
    require(len(runs) == 1, "mixed source runs")
    number = runs.pop()[0]
    require(current is None or number > current["source_run_number"], "stale source run")
    return generation(config, current, base_digest, {**(current["presets"] if current else {}), **batch}, number)


def plan_rollback(config, current, base_digest, target_digest, target):
    inspect_channel(target)
    require(target["publish_epoch"] == config["publish_epoch"] and
            dict(digest=target_digest, sequence=target["sequence"], source_run_number=target["source_run_number"])
            in current["history"], "rollback target outside retained history")
    return generation(config, current, base_digest, target["presets"], current["source_run_number"])


def validate_publish_guard(config, live, live_digest, base_digest, base_sequence, candidate,
                           target_digest="", target=None):
    inspect_channel(candidate)
    require(live_digest == base_digest and integer(base_sequence, 0) == (live["sequence"] if live else 0),
            "live channel changed")
    if target_digest:
        expected = plan_rollback(config, live, base_digest, target_digest, target)
    else:
        batch = {k: v for k, v in candidate["presets"].items()
                 if v["source_run_number"] == candidate["source_run_number"]}
        expected = build_channel_manifest(config, live, base_digest, batch)
    require(candidate == expected, "candidate does not extend the live channel")


class Registry:
    """Fetch only a single digest-bound blob. Never unpack ORAS-provided filenames."""

    def __init__(self, config, *, layout=None, anonymous=False):
        self.layout = Path(layout).resolve() if layout else None
        self.repo = self.layout.name if self.layout else config["registry"]
        self.tag = config["channel_tag"]
        self.flags = ["--oci-layout"] if layout else []
        self.anonymous = anonymous

    def tagged(self, tag, cwd=None):
        # Keep colons in temporary directory names out of ORAS's tag syntax.
        repo = os.path.relpath(self.layout, cwd) if self.layout and cwd else self.repo
        return f"{repo}:{tag}"

    def run(self, *args, cwd=None, timeout=12):
        if self.layout and cwd is None:
            cwd = self.layout.parent
        with tempfile.TemporaryDirectory() as tmp:
            flags = self.flags
            if self.anonymous:
                auth = Path(tmp) / "config.json"
                auth.write_bytes(b'{"auths":{}}')
                flags = [*flags, "--registry-config", str(auth)]
            return subprocess.run(["oras", *args, *flags], cwd=cwd, capture_output=True,
                                  check=True, timeout=timeout).stdout

    def resolve(self):
        try:
            digest = self.run("resolve", self.tagged(self.tag)).decode().strip()
        except subprocess.CalledProcessError as exc:
            if not re.search(rb": not found$|MANIFEST_UNKNOWN|NAME_UNKNOWN", exc.stderr):
                raise
            # Confirm tag absence independently. A new package may lack the tags endpoint.
            try:
                tags = self.run("repo", "tags", self.repo).decode().splitlines()
            except subprocess.CalledProcessError as tags_error:
                if not re.search(rb": not found$|NAME_UNKNOWN", tags_error.stderr):
                    raise
                tags = []
            require(self.tag not in tags, "inconsistent current tag")
            return ""
        require(matches(DIGEST, digest), "invalid channel digest")
        return digest

    def fetch(self, digest, path, limit, expected=None):
        require(matches(DIGEST, digest), "invalid manifest digest")
        raw = self.run("manifest", "fetch", f"{self.repo}@{digest}")
        require("sha256:" + hashlib.sha256(raw).hexdigest() == digest, "manifest hash mismatch")
        layers = json.loads(raw, object_pairs_hook=unique)["layers"]
        require(isinstance(layers, list) and len(layers) == 1, "unexpected layer count")
        layer = layers[0]
        blob = layer["digest"]
        require(matches(DIGEST, blob) and 0 < integer(layer["size"]) <= limit, "invalid layer")
        if expected:
            require(blob == "sha256:" + expected and layer["size"] == limit, "snapshot descriptor mismatch")
        self.run("blob", "fetch", "-o", str(path), f"{self.repo}@{blob}", timeout=180 if expected else 12)
        require(path.stat().st_size == layer["size"] and "sha256:" + sha256(path) == blob,
                "invalid layer contents")

    def channel(self, digest, validator=inspect_channel):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / CHANNEL
            self.fetch(digest, path, 65536)
            return validator(load(path))

    def snapshot(self, preset, entry, destination=None):
        validate_entry(preset, entry)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / ARCHIVE
            self.fetch(entry["digest"], path, entry["size_bytes"], entry["archive_sha256"])
            verify_archive(path, entry["archive_sha256"], PRESET_SPECS[preset][0], destination)


def transport_error(error):
    if isinstance(error, (subprocess.TimeoutExpired, FileNotFoundError)):
        return True
    return (isinstance(error, subprocess.CalledProcessError) and error.cmd[0] == "oras"
            and not re.search(rb"mismatch|checksum|verification failed|invalid digest|unexpected EOF",
                              error.stderr or b"", re.I))


def retry(operation):
    for attempt in range(3):
        try:
            return operation()
        except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as error:
            if attempt == 2 or not transport_error(error):
                raise
            time.sleep(2 ** attempt)


def resolve_channel(registry):
    try:
        digest = retry(registry.resolve)
        if not digest:
            print("::warning::No ccache channel yet")
            return dict(channel_json={}, channel_status="missing")
        channel = retry(lambda: registry.channel(digest))
        return dict(channel_json=channel["presets"], channel_status="ok")
    except ERRORS as error:
        status = "unknown" if transport_error(error) else "corrupt"
        print(f"::warning::Cannot read ccache channel ({status}), building cold")
        return dict(channel_json={}, channel_status=status)


def restore(registry, identity, status, entry, destination):
    # Only ever clear the disposable workspace cache. Extraction publishes a fresh directory atomically.
    require(destination == Path.cwd() / ".ccache", "unexpected restore destination")
    if destination.is_symlink():
        destination.unlink()
    elif destination.exists():
        shutil.rmtree(destination)
    result = dict(ccache_restore_corrupt=False, seed_allowed=False)
    try:
        if status in ("ok", "missing") and (entry is None or not check_compat(entry, identity)):
            result["seed_allowed"] = identity.get("msys2_source") == "ghcr"
            print("::warning::No compatible compiler snapshot")
        elif status == "unknown":
            print("::warning::Channel unavailable, building cold")
        else:
            require(status == "ok", "invalid channel")
            retry(lambda: registry.snapshot(identity["preset"], entry, destination))
            return result
    except ERRORS as error:
        # A failed zstd verification is an integrity error, not a network miss.
        transport = transport_error(error)
        result["ccache_restore_corrupt"] = not transport
        print("::warning::Snapshot unavailable, building cold" if transport else
              "::warning::REJECTED compiler snapshot, building cold and suppressing publication")
    destination.mkdir()
    return result


def validate_local():
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        cache = root / "original"
        restored = root / "restored"
        tools = (shutil.which("ccache"), shutil.which("gcc") or shutil.which("clang"),
                 shutil.which("g++") or shutil.which("clang++"))
        env = {k: v for k, v in os.environ.items() if not k.startswith("CCACHE_")}
        settings = root / "empty.conf"
        settings.touch()
        env.update(CCACHE_DIR=str(cache), CCACHE_CONFIGPATH=str(settings), CCACHE_TEMPDIR=str(root / "tmp"))

        def compile_pair():
            subprocess.run(["ccache", "-z"], env=env, cwd=root, check=True, capture_output=True)
            for compiler, src in zip(tools[1:], ("one.c", "two.cpp")):
                subprocess.run(["ccache", compiler, "-c", src], cwd=root, env=env, check=True)
            return read_ccache_stats(env=env)

        if all(tools):
            (root / "one.c").write_text("int one(void) {return 1;}\n")
            (root / "two.cpp").write_text("int two() {return 2;}\n")
            require(compile_pair().misses == 2, "expected two cold misses")
            run_ccache_prune(ccache_bin="ccache", evict_age="600s", env=env)
        else:
            print("ccache or compiler unavailable, testing archive only")
            (cache / "0").mkdir(parents=True)
            (cache / "0" / ("a" * 31 + "R")).write_bytes(b"example")
        path = root / ARCHIVE
        cap = PRESET_SPECS["linux-gcc-debug"][0]
        info = pack_archive(cache, path, cap)
        verify_archive(path, info["archive_sha256"], cap, restored)
        if all(tools):
            env["CCACHE_DIR"] = str(restored)
            require(compile_pair().direct_hits == 2, "restore did not produce two direct hits")
            (root / "one.c").write_text("int one(void) {return 3;}\n")
            stats = compile_pair()
            require(stats.direct_hits == stats.misses == 1, "edit should invalidate one unit")
        return dict(verified=True, compiler_tested=all(tools))


def write_outputs(result):
    print(encode(result))
    if output := os.environ.get("GITHUB_OUTPUT"):
        if os.name == "nt" and output.startswith("/"):
            output = subprocess.check_output(["cygpath", "-m", output], text=True).strip()
        with open(output, "a", encoding="utf-8") as stream:
            for key, value in result.items():
                print(f"{key}={value if isinstance(value, str) else encode(value)}", file=stream)


def execute(args):
    config = read_config(args.config)
    cmd = args.command
    if cmd == "read-config":
        return {("ccache_" + k if k != "ccache_source" else k): v for k, v in config.items()}
    if cmd == "validate-local":
        return validate_local()
    if cmd == "resolve-channel":
        return resolve_channel(Registry(config, anonymous=True))
    if cmd == "verify-archive":
        verify_archive(args.archive, args.expected_sha256, PRESET_SPECS[args.preset][0], args.destination)
        return dict(verified=True)
    if cmd == "pack-archive" and not args.candidate:
        return pack_archive(args.directory, args.archive, PRESET_SPECS[args.preset][0])
    if cmd == "check-compat":
        return dict(compatible=check_compat(load(args.entry), load(args.identity)))
    if cmd in ("restore", "decide-upload", "pack-archive"):
        env = os.environ
        status = env.get("CHANNEL_STATUS") or "unknown"
        presets = json.loads(env.get("CHANNEL_JSON") or "{}", object_pairs_hook=unique)
        identity = runner_identity()
        preset = identity["preset"]
        entry = presets.get(preset)
        if cmd == "restore":
            require(config["ccache_source"] == "ghcr" and env["GITHUB_ACTIONS"] == "true"
                    and Path(env["GITHUB_WORKSPACE"]).resolve() == Path.cwd(), "expected CI workspace")
            return restore(Registry(config, anonymous=True), identity, status, entry, Path.cwd() / ".ccache")
        allowed = (config["publish_enabled"] and env["GITHUB_REPOSITORY"] == REPO
                   and env.get("PUBLISH_EPOCH") == str(config["publish_epoch"])
                   and env["GITHUB_EVENT_NAME"] == "push" and env["GITHUB_RUN_ATTEMPT"] == "1"
                   and env["RESTORE_CORRUPT"] != "true" and decide_upload(
                       config, ref=env["GITHUB_REF"], ctest_filter=env["CTEST_FILTER"], identity=identity,
                       cacheable=int(env["CACHEABLE"]), misses=int(env["MISSES"]),
                       measured_zstd_bytes=int(env["ZSTD_BYTES"]), status=status, entry=entry))
        if cmd == "decide-upload":
            return dict(should_upload=allowed)
        require(allowed, "ineligible candidate")
        root = Path("ccache-candidate")
        root.mkdir()
        info = pack_archive(Path(env["CCACHE_DIR"]), root / ARCHIVE, PRESET_SPECS[preset][0])
        meta = validate_entry(preset, dict(**info, compat=identity, cpp_hash=env["CPP_HASH"],
                              source_sha=env["GITHUB_SHA"], source_run_id=int(env["GITHUB_RUN_ID"]),
                              source_run_number=int(env["GITHUB_RUN_NUMBER"]), run_attempt=1,
                              publish_epoch=config["publish_epoch"]), staged=False)
        (root / "metadata.json").write_text(encode(meta), encoding="utf-8")
        return dict(packed=True)
    current = inspect_channel(load(args.current_manifest)) if args.current_manifest else None
    if cmd == "inspect-channel":
        return current
    if cmd == "build-channel-manifest":
        result = build_channel_manifest(config, current, args.base_digest, load(args.batch))
    else:
        target = load(args.target_manifest) if args.target_manifest else None
        if cmd == "validate-publish-guard":
            validate_publish_guard(config, current, args.live_digest, args.base_digest, args.base_sequence,
                                   load(args.candidate_manifest), args.target_digest, target)
            return dict(publish_allowed=True)
        result = plan_rollback(config, current, args.base_digest, args.target_digest, target)
    args.output.write_text(encode(result), encoding="utf-8")
    return result


def parser():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--config", type=Path, default=CONFIG)
    commands = cli.add_subparsers(dest="command", required=True)
    for name in ("read-config", "resolve-channel", "restore", "decide-upload", "validate-local"):
        commands.add_parser(name)
    pack = commands.add_parser("pack-archive")
    mode = pack.add_mutually_exclusive_group(required=True)
    mode.add_argument("--candidate", action="store_true")
    mode.add_argument("--preset", choices=PRESET_SPECS)
    pack.add_argument("--directory", type=Path, default=Path(".ccache"))
    verify = commands.add_parser("verify-archive")
    verify.add_argument("--preset", choices=PRESET_SPECS, required=True)
    verify.add_argument("--expected-sha256", required=True)
    verify.add_argument("--destination", type=Path)
    for command in (pack, verify):
        command.add_argument("--archive", type=Path, default=Path(ARCHIVE))
    compat = commands.add_parser("check-compat")
    compat.add_argument("--entry", required=True)
    compat.add_argument("--identity", required=True)
    inspect = commands.add_parser("inspect-channel")
    build = commands.add_parser("build-channel-manifest")
    build.add_argument("--batch", required=True)
    rollback = commands.add_parser("plan-rollback")
    guard = commands.add_parser("validate-publish-guard")
    guard.add_argument("--base-sequence", type=int, required=True)
    guard.add_argument("--live-digest", default="")
    guard.add_argument("--candidate-manifest", required=True)
    for command in (inspect, build, rollback, guard):
        command.add_argument("--current-manifest", required=command in (inspect, rollback))
        if command is not inspect:
            command.add_argument("--base-digest", default="")
        if command in (rollback, guard):
            command.add_argument("--target-digest", required=command is rollback, default="")
            command.add_argument("--target-manifest", required=command is rollback)
        if command in (build, rollback):
            command.add_argument("--output", type=Path, required=True)
    return cli


if __name__ == "__main__":
    args = parser().parse_args()
    try:
        write_outputs(execute(args))
    except ERRORS as exc:
        sys.exit(f"ccache {args.command}: {exc}")
