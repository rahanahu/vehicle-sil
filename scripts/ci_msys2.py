#!/usr/bin/env python3
"""MSYS2 CI repo-lockfile pinning and offline checks. JSON goes to stdout, scalars to GITHUB_OUTPUT."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
import hashlib
import io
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
from urllib.error import HTTPError, URLError
from urllib.parse import quote, unquote, urlsplit
from urllib.request import Request, urlopen

CONFIG = Path(__file__).resolve().parents[1] / ".github/msys2-ci.json"
CACHE_LIMIT_BYTES = 10_000_000_000
MIN_HEADROOM_BYTES = 200_000_000
# Shared by main CI budget planning. MSYS2 and compiler grants are budgeted separately.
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
REPOS = ("msys", "ucrt64")
REPO_SUBDIRS = {"msys": "msys/x86_64", "ucrt64": "mingw/ucrt64"}
CORE_RUNTIME_PACKAGES = frozenset({"msys2-keyring", "msys2-runtime", "pacman", "bash", "mintty"})

CANONICAL_REPO_URL = "https://github.com/rahanahu/vehicle-sil.git"
LOCK_BRANCH = "ci-data/msys2-lock"
REPO_BASE_URL = "https://repo.msys2.org"
BASE_FALLBACK_URL = "https://github.com/msys2/msys2-installer/releases/download"

HEX = r"[0-9a-f]{64}"
DIGEST = "sha256:" + HEX
SHA_RE = r"[0-9a-f]{40}"
PACKAGE = r"[A-Za-z0-9_+][A-Za-z0-9_+@.-]*"
VERSION = r"[A-Za-z0-9_+.~:@-]+"
PKG_FILENAME = r"[A-Za-z0-9_+][A-Za-z0-9_+.~:@-]*\.pkg\.tar\.zst"
BASE_VERSION_RE = r"\d{8}"
GENERATION_ID_RE = r"lock-[1-9][0-9]*-[0-9a-f]{12}"
TIMESTAMP_RE = r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z"

ZSTD_MAGIC = b"\x28\xb5\x2f\xfd"
USER_AGENT = "vehicle-sil-ci-msys2/2"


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


def file_sha256(path):
    with Path(path).open("rb", buffering=0) as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def utc_now():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def validate_timestamp(value):
    require(matches(TIMESTAMP_RE, value), "invalid UTC timestamp")
    try:
        datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError as exc:
        raise ValueError("invalid UTC timestamp") from exc
    return value


def _check_https_url_hygiene(url, expected_host):
    require(isinstance(url, str) and bool(url), "empty URL")
    require(not re.search(r"[\x00-\x20\x7f\\]", url), f"unsafe characters in URL: {url!r}")
    require("?" not in url and "#" not in url, f"query or fragment forbidden in URL: {url!r}")
    parsed = urlsplit(url)
    require(parsed.scheme == "https", f"non-HTTPS URL forbidden: {url!r}")
    require(parsed.netloc == expected_host and parsed.hostname == expected_host
            and parsed.port is None and parsed.username is None and parsed.password is None,
            f"disallowed host in URL: {url!r}")
    raw_segments = parsed.path.split("/")
    require(all(seg != ".." and seg != "." for seg in raw_segments), f"path traversal in URL: {url!r}")
    decoded_path = unquote(parsed.path)
    require(not re.search(r"[\x00-\x1f\x7f\\]", decoded_path), f"encoded control char in URL: {url!r}")
    require(all(seg != ".." and seg != "." for seg in decoded_path.split("/")),
            f"encoded path traversal in URL: {url!r}")
    return parsed


def build_package_url(repo, filename, *, repo_base_url=REPO_BASE_URL):
    require(repo in REPO_SUBDIRS, f"unsupported MSYS2 repo {repo!r}")
    require(matches(PKG_FILENAME, filename) and ".." not in filename, f"invalid package filename {filename!r}")
    encoded = quote(filename, safe="-_.~")
    return f"{repo_base_url}/{REPO_SUBDIRS[repo]}/{encoded}"


def validate_package_url(url, repo, filename, *, repo_base_url=REPO_BASE_URL):
    require(repo in REPO_SUBDIRS, f"unsupported MSYS2 repo {repo!r}")
    require(matches(PKG_FILENAME, filename) and ".." not in filename, f"invalid package filename {filename!r}")
    _check_https_url_hygiene(url, "repo.msys2.org")
    prefix = f"{repo_base_url}/{REPO_SUBDIRS[repo]}/"
    require(url.startswith(prefix), f"package URL outside allowlist {prefix}: {url!r}")
    segment = url[len(prefix):]
    require("/" not in segment and matches(r"(?:[A-Za-z0-9_.~:@+-]|%[0-9A-Fa-f]{2})+", segment),
            f"malformed package URL segment: {url!r}")
    decoded = unquote(segment)
    require(decoded == filename and "/" not in decoded and "\\" not in decoded and ".." not in decoded,
            f"package URL does not match filename {filename!r}: {url!r}")
    return url


def build_base_entry(version, sha256_hex, *, repo_base_url=REPO_BASE_URL, fallback_base_url=BASE_FALLBACK_URL):
    require(matches(BASE_VERSION_RE, version), f"invalid base version {version!r}")
    require(matches(HEX, sha256_hex), "invalid base SHA-256")
    filename = f"msys2-base-x86_64-{version}.tar.zst"
    tag = f"{version[:4]}-{version[4:6]}-{version[6:8]}"
    entry = {
        "version": version,
        "filename": filename,
        "url": f"{repo_base_url}/distrib/x86_64/{filename}",
        "fallback_url": f"{fallback_base_url}/{tag}/{filename}",
        "sha256": sha256_hex,
    }
    return validate_base(entry, repo_base_url=repo_base_url, fallback_base_url=fallback_base_url)


def validate_base(base, *, repo_base_url=REPO_BASE_URL, fallback_base_url=BASE_FALLBACK_URL):
    require(isinstance(base, dict) and set(base) == {"version", "filename", "url", "fallback_url", "sha256"},
            "invalid base tarball metadata")
    version = base["version"]
    require(matches(BASE_VERSION_RE, version), "invalid base version")
    filename = f"msys2-base-x86_64-{version}.tar.zst"
    require(base["filename"] == filename, "base filename mismatch")
    expected_url = f"{repo_base_url}/distrib/x86_64/{filename}"
    tag = f"{version[:4]}-{version[4:6]}-{version[6:8]}"
    expected_fallback = f"{fallback_base_url}/{tag}/{filename}"
    _check_https_url_hygiene(base["url"], "repo.msys2.org")
    _check_https_url_hygiene(base["fallback_url"], "github.com")
    require(base["url"] == expected_url, f"disallowed base URL: {base['url']!r}")
    require(base["fallback_url"] == expected_fallback, f"disallowed base fallback URL: {base['fallback_url']!r}")
    require(matches(HEX, base["sha256"]), "invalid base SHA-256")
    return base


def read_config(path=CONFIG):
    c = load(path)
    expected_keys = {
        "schema",
        "schedule_enabled",
        "publish_enabled",
        "ci_source",
        "lock_branch",
        "retention_count",
        "recipe_version",
        "repo_base_url",
        "base_installer_fallback_base_url",
        "cache_headroom_bytes",
        "cache_limit_bytes",
        "profiles",
    }
    require(isinstance(c, dict) and set(c) == expected_keys, "invalid config keys")
    require(integer(c["schema"]) == 1 and isinstance(c["profiles"], dict) and set(c["profiles"]) == set(PROFILES),
            "invalid config")
    for key in ("publish_enabled", "schedule_enabled"):
        require(type(c[key]) is bool, f"invalid {key}")
    require(c["ci_source"] in ("cache", "lockfile"), "invalid CI source")
    require(c["lock_branch"] == LOCK_BRANCH, "unexpected lock branch")
    require(c["repo_base_url"] == REPO_BASE_URL, "unexpected repo_base_url")
    require(c["base_installer_fallback_base_url"] == BASE_FALLBACK_URL, "unexpected base_installer_fallback_base_url")
    integer(c["recipe_version"])
    integer(c["retention_count"], 2)
    limit = integer(c["cache_limit_bytes"])
    margin = integer(c["cache_headroom_bytes"], MIN_HEADROOM_BYTES)
    require(limit <= CACHE_LIMIT_BYTES and margin < limit, "invalid cache budget")
    for p in PROFILES:
        profile = c["profiles"][p]
        require(isinstance(profile, dict) and profile.get("msystem") == "UCRT64"
                and profile.get("preset") == f"windows-mingw-{p}", "invalid MSYS2 preset")
        packages = profile.get("packages")
        require(isinstance(packages, list) and packages and len(set(packages)) == len(packages)
                and all(matches(PACKAGE, pkg) for pkg in packages), "invalid package list")
        for owner, package in (("release", "python-jsonschema"), ("control", "grpc")):
            require((f"mingw-w64-ucrt-x86_64-{package}" in packages) == (owner == p),
                    f"unexpected {package} selection for {p}")
    return c


def config_outputs(c):
    out = {k: c[k] for k in (
        "publish_enabled",
        "schedule_enabled",
        "ci_source",
        "lock_branch",
        "recipe_version",
        "retention_count",
        "repo_base_url",
        "base_installer_fallback_base_url",
        "cache_headroom_bytes",
        "cache_limit_bytes",
    )}
    for p in PROFILES:
        packages = " ".join(c["profiles"][p]["packages"])
        out[p + "_packages"] = packages
        out[p + "_pkg_hash"] = sha(packages)[:12]
        out[p + "_preset"] = c["profiles"][p]["preset"]
    return out


def parse_pacman_inventory(text):
    packages = {}
    for line in text.splitlines():
        match = re.fullmatch(rf"({PACKAGE})[ \t]+({VERSION})", line)
        require(match, "malformed pacman -Q line")
        name, version = match.groups()
        require(name not in packages, f"duplicate package {name}")
        packages[name] = version
    require(packages, "empty pacman inventory")
    return dict(sorted(packages.items()))


def normalize_packages(text, profile, recipe_version, msystem="UCRT64"):
    require(profile in PROFILES and msystem == "UCRT64", "invalid profile or MSYSTEM")
    packages = parse_pacman_inventory(text)
    return dict(profile=profile, recipe_version=integer(recipe_version), msystem=msystem, packages=packages)


def compute_profile_lock_hash(profile, profile_data, base_sha256, recipe_version):
    require(profile in PROFILES and matches(HEX, base_sha256), "invalid profile or base SHA-256")
    payload = {
        "profile": profile,
        "base_sha256": base_sha256,
        "recipe_version": integer(recipe_version),
        "packages_hash": profile_data["packages_hash"],
        "removed_base_packages": list(profile_data["removed_base_packages"]),
        "packages": profile_data["packages"],
    }
    return sha(encode(payload))


def compute_env_id(lock_hashes, recipe_version):
    require(isinstance(lock_hashes, dict) and set(lock_hashes) == set(PROFILES)
            and all(matches(HEX, h) for h in lock_hashes.values()),
            "expected release and control lock hashes")
    return sha(encode(dict(locks=lock_hashes, recipe_version=integer(recipe_version))))[:16]


def lock_cache_key(profile, lock_hash):
    require(profile in PROFILES and matches(HEX, lock_hash), "invalid profile or lock hash")
    return f"msys64-ucrt64-lock-v1-{profile}-{lock_hash}"


def validate_package_entry(pkg, *, repo_base_url=REPO_BASE_URL):
    expected_keys = {"name", "version", "repo", "filename", "url", "sig_url", "sha256"}
    require(isinstance(pkg, dict) and set(pkg) == expected_keys, "invalid package entry keys")
    require(matches(PACKAGE, pkg["name"]), f"invalid package name {pkg['name']!r}")
    require(matches(VERSION, pkg["version"]), f"invalid package version {pkg['version']!r}")
    require(pkg["repo"] in REPOS, f"invalid package repo {pkg['repo']!r}")
    validate_package_url(pkg["url"], pkg["repo"], pkg["filename"], repo_base_url=repo_base_url)
    require(pkg["sig_url"] == pkg["url"] + ".sig", f"sig_url must equal url + '.sig': {pkg['sig_url']!r}")
    _check_https_url_hygiene(pkg["sig_url"], "repo.msys2.org")
    require(matches(HEX, pkg["sha256"]), f"invalid package SHA-256 for {pkg['name']!r}")
    return pkg


def validate_profile_lock(profile, entry, base_sha256, recipe_version, *, repo_base_url=REPO_BASE_URL):
    require(profile in PROFILES, f"invalid profile {profile!r}")
    expected_keys = {"packages_hash", "lock_hash", "removed_base_packages", "packages"}
    require(isinstance(entry, dict) and set(entry) == expected_keys, f"invalid {profile} profile keys")
    require(matches(HEX, entry["packages_hash"]), f"invalid {profile} packages_hash")
    removed = entry["removed_base_packages"]
    require(isinstance(removed, list) and all(matches(PACKAGE, p) for p in removed),
            f"invalid {profile} removed_base_packages")
    require(removed == sorted(set(removed)), f"{profile} removed_base_packages must be sorted and unique")
    removed_set = set(removed)
    pkgs = entry["packages"]
    require(isinstance(pkgs, list), f"invalid {profile} packages list")
    seen_names = set()
    sort_keys = []
    for pkg in pkgs:
        validate_package_entry(pkg, repo_base_url=repo_base_url)
        name = pkg["name"]
        require(name not in seen_names, f"duplicate package {name!r} in {profile}")
        require(name not in removed_set, f"package {name!r} both removed and installed in {profile}")
        seen_names.add(name)
        sort_keys.append((pkg["repo"], name))
    require(sort_keys == sorted(sort_keys), f"{profile} packages must be sorted by (repo, name)")
    expected_hash = compute_profile_lock_hash(profile, entry, base_sha256, recipe_version)
    require(matches(HEX, entry["lock_hash"]) and entry["lock_hash"] == expected_hash,
            f"incorrect {profile} lock_hash")
    return entry


def validate_lock(lock, *, expected_recipe_version=None, repo_base_url=REPO_BASE_URL,
                  fallback_base_url=BASE_FALLBACK_URL):
    expected_keys = {
        "schema",
        "sequence",
        "generation_id",
        "published_at",
        "source_sha",
        "recipe_version",
        "env_id",
        "base",
        "profiles",
    }
    require(isinstance(lock, dict) and set(lock) == expected_keys, "invalid lockfile schema")
    require(integer(lock["schema"]) == 1, "unsupported lockfile schema version")
    seq = integer(lock["sequence"])
    recipe = integer(lock["recipe_version"])
    if expected_recipe_version is not None:
        require(recipe == integer(expected_recipe_version), "lockfile recipe_version mismatch")
    validate_timestamp(lock["published_at"])
    require(matches(SHA_RE, lock["source_sha"]), "invalid source_sha")
    base = validate_base(lock["base"], repo_base_url=repo_base_url, fallback_base_url=fallback_base_url)
    profiles = lock["profiles"]
    require(isinstance(profiles, dict) and set(profiles) == set(PROFILES), "both release and control profiles required")
    for p in PROFILES:
        validate_profile_lock(p, profiles[p], base["sha256"], recipe, repo_base_url=repo_base_url)
    require(profiles["release"]["packages_hash"] != profiles["control"]["packages_hash"]
            and profiles["release"]["lock_hash"] != profiles["control"]["lock_hash"],
            "release and control profiles must be distinct")
    expected_env_id = compute_env_id({p: profiles[p]["lock_hash"] for p in PROFILES}, recipe)
    require(lock["env_id"] == expected_env_id, "incorrect env_id")
    expected_gen_id = f"lock-{seq}-{expected_env_id[:12]}"
    require(matches(GENERATION_ID_RE, lock["generation_id"]) and lock["generation_id"] == expected_gen_id,
            "incorrect generation_id")
    return lock


def validate_history(history, current_lock=None, *, max_retention=None):
    require(isinstance(history, dict) and set(history) == {"schema", "generations"}, "invalid history schema")
    require(integer(history["schema"]) == 1, "unsupported history schema version")
    gens = history["generations"]
    require(isinstance(gens, list) and len(gens) >= 1, "history must contain at least one generation")
    if max_retention is not None:
        require(len(gens) <= integer(max_retention, 2), "history exceeds retention_count")
    seen_ids = set()
    prev_seq = None
    for g in gens:
        validate_lock(g)
        gid = g["generation_id"]
        require(gid not in seen_ids, f"duplicate generation_id {gid!r} in history")
        seen_ids.add(gid)
        if prev_seq is not None:
            require(g["sequence"] < prev_seq, "history sequences must strictly decrease")
        prev_seq = g["sequence"]
    if current_lock is not None:
        validate_lock(current_lock)
        require(gens[0] == current_lock, "history head does not match current lock")
    return history


def lock_outputs(lock):
    validate_lock(lock)
    out = {
        "sequence": lock["sequence"],
        "generation_id": lock["generation_id"],
        "recipe_version": lock["recipe_version"],
        "env_id": lock["env_id"],
        "base_version": lock["base"]["version"],
        "base_sha256": lock["base"]["sha256"],
    }
    for p in PROFILES:
        prof = lock["profiles"][p]
        out[f"{p}_packages_hash"] = prof["packages_hash"]
        out[f"{p}_lock_hash"] = prof["lock_hash"]
        out[f"{p}_cache_key"] = lock_cache_key(p, prof["lock_hash"])
    return out


def validate_profile_candidate(cand, expected_profile=None):
    expected_keys = {"schema", "profile", "recipe_version", "base", "data"}
    require(isinstance(cand, dict) and set(cand) == expected_keys, "invalid profile candidate schema")
    require(integer(cand["schema"]) == 1, "invalid candidate schema version")
    profile = cand["profile"]
    require(profile in PROFILES, "invalid candidate profile")
    if expected_profile is not None:
        require(profile == expected_profile, f"expected {expected_profile} candidate, got {profile}")
    recipe = integer(cand["recipe_version"])
    base = validate_base(cand["base"])
    validate_profile_lock(profile, cand["data"], base["sha256"], recipe)
    return cand


def parse_alpm_desc(text):
    fields = {}
    current = None
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            current = None
            continue
        if line.startswith("%") and line.endswith("%") and len(line) > 2:
            current = line[1:-1]
            fields.setdefault(current, [])
        elif current is not None:
            fields[current].append(line)
    return fields


def parse_sync_db(path, repo):
    require(repo in REPOS, f"invalid repo {repo!r}")
    raw = Path(path).read_bytes()
    if raw[:4] == ZSTD_MAGIC:
        proc = subprocess.run(["zstd", "-dc"], input=raw, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        require(proc.returncode == 0, f"zstd failed to decompress {path}: {proc.stderr.decode(errors='replace')}")
        tar_bytes = proc.stdout
        mode = "r:"
    else:
        tar_bytes = raw
        mode = "r:*"
    entries = {}
    with tarfile.open(fileobj=io.BytesIO(tar_bytes), mode=mode) as tf:
        for member in tf.getmembers():
            if not member.isfile() or not member.name.endswith("/desc"):
                continue
            fh = tf.extractfile(member)
            if fh is None:
                continue
            fields = parse_alpm_desc(fh.read().decode("utf-8"))
            name = (fields.get("NAME") or [""])[0]
            version = (fields.get("VERSION") or [""])[0]
            filename = (fields.get("FILENAME") or [""])[0]
            sha256_sum = (fields.get("SHA256SUM") or [""])[0].lower()
            pgpsig = "".join(fields.get("PGPSIG") or [])
            require(matches(PACKAGE, name) and matches(VERSION, version), f"malformed desc in {repo}.db")
            require(matches(PKG_FILENAME, filename) and matches(HEX, sha256_sum),
                    f"invalid filename or SHA-256 for {name} in {repo}.db")
            entries[name] = {
                "name": name,
                "version": version,
                "repo": repo,
                "filename": filename,
                "sha256": sha256_sum,
                "pgpsig": pgpsig,
            }
    require(entries, f"empty pacman sync db {path}")
    return entries


def generate_profile_lock(*, profile, recipe_version, base, base_inventory_text, final_inventory_text,
                          pkg_cache_dir, sync_db_dir, require_sig_files=False):
    require(profile in PROFILES, f"invalid profile {profile!r}")
    recipe = integer(recipe_version)
    validate_base(base)
    base_pkgs = parse_pacman_inventory(base_inventory_text)
    final_pkgs = parse_pacman_inventory(final_inventory_text)
    removed = sorted(name for name in base_pkgs if name not in final_pkgs)
    delta = {name: ver for name, ver in final_pkgs.items() if base_pkgs.get(name) != ver}

    sync_dir = Path(sync_db_dir)
    cache_dir = Path(pkg_cache_dir)
    db_index = {}
    for repo in REPOS:
        db_path = sync_dir / f"{repo}.db"
        require(db_path.is_file(), f"missing sync db {db_path}")
        for name, info in parse_sync_db(db_path, repo).items():
            require(name not in db_index, f"package {name!r} duplicated across msys.db and ucrt64.db")
            db_index[name] = info

    packages = []
    for name, version in sorted(delta.items()):
        require(name in db_index, f"delta package {name!r} not found in msys/ucrt64 sync dbs")
        info = db_index[name]
        require(info["version"] == version,
                f"delta package {name!r} version {version!r} != sync db {info['version']!r}")
        pkg_file = cache_dir / info["filename"]
        require(pkg_file.is_file(), f"missing downloaded package {pkg_file}")
        actual_sha = file_sha256(pkg_file)
        require(actual_sha == info["sha256"],
                f"SHA-256 mismatch for {info['filename']}: cache {actual_sha} != db {info['sha256']}")
        sig_file = cache_dir / (info["filename"] + ".sig")
        if sig_file.is_file():
            require(sig_file.stat().st_size > 0, f"empty signature file {sig_file}")
        else:
            require(not require_sig_files, f"missing signature file {sig_file}")
            require(bool(info["pgpsig"]), f"missing PGP signature metadata for {name!r}")
        url = build_package_url(info["repo"], info["filename"])
        packages.append({
            "name": name,
            "version": version,
            "repo": info["repo"],
            "filename": info["filename"],
            "url": url,
            "sig_url": url + ".sig",
            "sha256": actual_sha,
        })

    packages.sort(key=lambda item: (item["repo"], item["name"]))
    packages_hash = sha(encode(normalize_packages(final_inventory_text, profile, recipe)))
    profile_data = {
        "packages_hash": packages_hash,
        "removed_base_packages": removed,
        "packages": packages,
    }
    profile_data["lock_hash"] = compute_profile_lock_hash(profile, profile_data, base["sha256"], recipe)
    candidate = {
        "schema": 1,
        "profile": profile,
        "recipe_version": recipe,
        "base": base,
        "data": profile_data,
    }
    return validate_profile_candidate(candidate, expected_profile=profile)


def merge_profile_candidates(release_cand, control_cand, *, sequence=1, source_sha, published_at=None):
    validate_profile_candidate(release_cand, expected_profile="release")
    validate_profile_candidate(control_cand, expected_profile="control")
    require(release_cand["base"] == control_cand["base"], "release and control base tarballs differ")
    require(release_cand["recipe_version"] == control_cand["recipe_version"],
            "release and control recipe_version differ")
    seq = integer(sequence)
    recipe = release_cand["recipe_version"]
    profiles = {
        "release": release_cand["data"],
        "control": control_cand["data"],
    }
    env_id = compute_env_id({p: profiles[p]["lock_hash"] for p in PROFILES}, recipe)
    lock = {
        "schema": 1,
        "sequence": seq,
        "generation_id": f"lock-{seq}-{env_id[:12]}",
        "published_at": published_at or utc_now(),
        "source_sha": source_sha,
        "recipe_version": recipe,
        "env_id": env_id,
        "base": release_cand["base"],
        "profiles": profiles,
    }
    return validate_lock(lock)


def compare_lock(current_lock, candidate_lock, *, bootstrap=False, validate_mode=False, fetch_failed=False):
    require(not fetch_failed, "lock retrieval failed")
    validate_lock(candidate_lock)
    if bootstrap:
        require(current_lock is None, "bootstrap requires absent lock branch")
    elif not validate_mode:
        require(current_lock is not None, "missing current lock")
    if current_lock is not None:
        validate_lock(current_lock)

    if current_lock is None:
        release_changed = True
        control_changed = True
        base_changed = True
        recipe_changed = True
    else:
        release_changed = (
            current_lock["profiles"]["release"]["packages_hash"]
            != candidate_lock["profiles"]["release"]["packages_hash"]
        )
        control_changed = (
            current_lock["profiles"]["control"]["packages_hash"]
            != candidate_lock["profiles"]["control"]["packages_hash"]
        )
        base_changed = current_lock["base"]["sha256"] != candidate_lock["base"]["sha256"]
        recipe_changed = current_lock["recipe_version"] != candidate_lock["recipe_version"]

    differs = release_changed or control_changed or base_changed or recipe_changed
    changed = True if (bootstrap or validate_mode) else differs
    if bootstrap:
        reason = "bootstrap"
    elif validate_mode:
        reason = "validate"
    elif differs:
        reason = "changed"
    else:
        reason = "unchanged"

    return {
        "changed": changed,
        "needs_update": changed,
        "release_changed": release_changed,
        "control_changed": control_changed,
        "base_changed": base_changed,
        "recipe_changed": recipe_changed,
        "reason": reason,
        "env_id": candidate_lock["env_id"],
        "release_lock_hash": candidate_lock["profiles"]["release"]["lock_hash"],
        "control_lock_hash": candidate_lock["profiles"]["control"]["lock_hash"],
        "release_packages_hash": candidate_lock["profiles"]["release"]["packages_hash"],
        "control_packages_hash": candidate_lock["profiles"]["control"]["packages_hash"],
    }


def build_adopted_lock(candidate_lock, current_lock, current_history, *, source_sha, retention_count,
                       bootstrap=False, published_at=None):
    validate_lock(candidate_lock)
    keep = integer(retention_count, 2)
    require(matches(SHA_RE, source_sha), "invalid source_sha")
    if bootstrap:
        require(current_lock is None and current_history is None, "bootstrap requires absent lock and history")
        seq = 1
        prior = []
    else:
        require(current_lock is not None and current_history is not None, "existing lock and history required")
        validate_history(current_history, current_lock)
        seq = current_lock["sequence"] + 1
        prior = list(current_history["generations"])

    env_id = candidate_lock["env_id"]
    adopted = {
        "schema": 1,
        "sequence": seq,
        "generation_id": f"lock-{seq}-{env_id[:12]}",
        "published_at": published_at or utc_now(),
        "source_sha": source_sha,
        "recipe_version": candidate_lock["recipe_version"],
        "env_id": env_id,
        "base": candidate_lock["base"],
        "profiles": candidate_lock["profiles"],
    }
    validate_lock(adopted)
    history = {"schema": 1, "generations": [adopted, *prior][:keep]}
    validate_history(history, adopted, max_retention=keep)
    return adopted, history


def plan_rollback(current_lock, current_history, target_generation, *, source_sha, retention_count,
                  published_at=None):
    validate_history(current_history, current_lock)
    require(matches(GENERATION_ID_RE, target_generation), "invalid target_generation")
    require(target_generation != current_lock["generation_id"], "cannot roll back to active generation")
    target = next((g for g in current_history["generations"] if g["generation_id"] == target_generation), None)
    require(target is not None, "rollback target outside retained history")
    return build_adopted_lock(target, current_lock, current_history, source_sha=source_sha,
                              retention_count=retention_count, bootstrap=False, published_at=published_at)


def validate_adopt_guard(*, config, expected_main_sha, live_main_sha, base_commit, live_commit, base_sequence,
                         live_lock, live_history, candidate_lock, candidate_history, retention_count=None,
                         bootstrap=False):
    require(isinstance(config, dict) and config.get("publish_enabled") is True,
            "MSYS2 lockfile adoption is disabled in config")
    require(matches(SHA_RE, expected_main_sha) and matches(SHA_RE, live_main_sha)
            and expected_main_sha == live_main_sha, "origin/main does not match GITHUB_SHA")
    keep = integer(retention_count if retention_count is not None else config["retention_count"], 2)
    validate_history(candidate_history, candidate_lock, max_retention=keep)
    require(candidate_lock["source_sha"] == expected_main_sha, "candidate source_sha does not match main")
    integer(base_sequence, 0)
    require(candidate_lock["sequence"] > base_sequence, "non-increasing lock sequence")
    if bootstrap:
        require(not base_commit and not live_commit and base_sequence == 0
                and live_lock is None and live_history is None,
                "bootstrap requires absent lock branch")
        require(candidate_lock["sequence"] == 1 and len(candidate_history["generations"]) == 1,
                "bootstrap must start at sequence 1 with single generation")
        return True
    require(matches(SHA_RE, base_commit) and matches(SHA_RE, live_commit) and live_commit == base_commit,
            "live lock branch drifted from expected baseline commit")
    require(live_lock is not None and live_history is not None, "missing live lock or history")
    validate_history(live_history, live_lock)
    require(live_lock["sequence"] == base_sequence, "live lock sequence drifted")
    require(candidate_lock["sequence"] == live_lock["sequence"] + 1, "candidate sequence must advance by 1")
    expected_tail = live_history["generations"][: keep - 1]
    require(candidate_history["generations"][1:] == expected_tail,
            "candidate history does not preserve live history")
    return True


def make_strict_pacman_conf(text):
    """Return a pacman.conf copy that unconditionally enforces LocalFileSigLevel = Required."""
    lines = text.splitlines()
    out = []
    in_options = False
    saw_options = False
    inserted = False
    for line in lines:
        stripped = line.strip()
        if stripped.startswith("[") and stripped.endswith("]"):
            if in_options and not inserted:
                out.append("LocalFileSigLevel = Required")
                inserted = True
            in_options = stripped == "[options]"
            if in_options:
                saw_options = True
            out.append(line)
            continue
        if in_options and re.match(r"^\s*LocalFileSigLevel\s*=", line):
            continue
        out.append(line)
    if in_options and not inserted:
        out.append("LocalFileSigLevel = Required")
        inserted = True
    require(saw_options and inserted, "pacman.conf missing [options] section")
    return "\n".join(out) + "\n"


def _http_get_bytes(url, *, retries=3, timeout=60, opener=urlopen):
    last_error = None
    for attempt in range(1, retries + 1):
        try:
            req = Request(url, headers={"User-Agent": USER_AGENT})
            with opener(req, timeout=timeout) as resp:
                status = getattr(resp, "status", 200)
                require(status == 200, f"HTTP {status} for {url}")
                return resp.read()
        except (HTTPError, URLError, OSError, TimeoutError, ValueError) as exc:
            last_error = exc
            if attempt < retries:
                time.sleep(min(2 * attempt, 5))
    raise OSError(f"failed to fetch {url}: {last_error}") from last_error


def _download_file(url, dest, *, retries=3, timeout=120, opener=urlopen):
    dest = Path(dest)
    tmp = dest.with_suffix(dest.suffix + ".part")
    last_error = None
    for attempt in range(1, retries + 1):
        try:
            req = Request(url, headers={"User-Agent": USER_AGENT})
            with opener(req, timeout=timeout) as resp:
                status = getattr(resp, "status", 200)
                require(status == 200, f"HTTP {status} for {url}")
                with tmp.open("wb") as out:
                    shutil.copyfileobj(resp, out, 1024 * 1024)
            os.replace(tmp, dest)
            return dest
        except (HTTPError, URLError, OSError, TimeoutError, ValueError) as exc:
            last_error = exc
            if tmp.exists():
                tmp.unlink()
            if attempt < retries:
                time.sleep(min(2 * attempt, 5))
    raise OSError(f"failed to download {url}: {last_error}") from last_error


def resolve_latest_base(*, repo_base_url=REPO_BASE_URL, fallback_base_url=BASE_FALLBACK_URL, opener=urlopen):
    require(repo_base_url == REPO_BASE_URL, f"unexpected repo_base_url: {repo_base_url!r}")
    require(fallback_base_url == BASE_FALLBACK_URL,
            f"unexpected base_installer_fallback_base_url: {fallback_base_url!r}")
    index_url = f"{repo_base_url}/distrib/x86_64/"
    _check_https_url_hygiene(index_url, "repo.msys2.org")
    html = _http_get_bytes(index_url, opener=opener).decode("utf-8", errors="replace")
    versions = sorted(set(re.findall(r"msys2-base-x86_64-(\d{8})\.tar\.zst(?![.\w-])", html)))
    require(versions, f"no msys2-base-x86_64-YYYYMMDD.tar.zst found at {index_url}")
    version = versions[-1]
    filename = f"msys2-base-x86_64-{version}.tar.zst"
    tag = f"{version[:4]}-{version[4:6]}-{version[6:8]}"
    sha_url = f"{fallback_base_url}/{tag}/{filename}.sha256"
    _check_https_url_hygiene(sha_url, "github.com")
    sha_text = _http_get_bytes(sha_url, opener=opener).decode("utf-8", errors="replace").strip()
    match = re.fullmatch(rf"({HEX})[ \t]+\*?{re.escape(filename)}", sha_text)
    require(match, f"malformed base checksum at {sha_url}: {sha_text!r}")
    return build_base_entry(version, match.group(1), repo_base_url=repo_base_url,
                            fallback_base_url=fallback_base_url)


def _download_verified_base(base, archive_path, *, opener=urlopen):
    validate_base(base)
    archive_path = Path(archive_path)
    errors = []
    for url in (base["url"], base["fallback_url"]):
        try:
            _download_file(url, archive_path, opener=opener)
            actual = file_sha256(archive_path)
            if actual == base["sha256"]:
                return archive_path
            archive_path.unlink(missing_ok=True)
            errors.append(f"{url}: SHA-256 mismatch ({actual})")
        except OSError as exc:
            errors.append(f"{url}: {exc}")
    raise ValueError("failed to download verified base tarball: " + "; ".join(errors))


def _extract_tar_zst(archive_path, dest_parent, *, runner=subprocess.run):
    archive_path = Path(archive_path)
    dest_parent = Path(dest_parent)
    dest_parent.mkdir(parents=True, exist_ok=True)
    with archive_path.open("rb") as raw_stream:
        magic = raw_stream.read(4)
    if magic == ZSTD_MAGIC:
        # Stream zstd -> tar via stdin with cwd=dest_parent to avoid Windows GNU tar 'C:' host parsing.
        with archive_path.open("rb") as src:
            z = subprocess.Popen(["zstd", "-dc"], stdin=src, stdout=subprocess.PIPE)
            t = subprocess.Popen(["tar", "-xf", "-"], stdin=z.stdout, cwd=dest_parent)
            assert z.stdout is not None
            z.stdout.close()
            t_rc = t.wait()
            z_rc = z.wait()
            require(z_rc == 0 and t_rc == 0, f"failed to extract {archive_path} (zstd={z_rc}, tar={t_rc})")
    else:
        with tarfile.open(archive_path, "r:*") as tf:
            tf.extractall(dest_parent)


def pin_mirrorlists(msys_root, *, repo_base_url=REPO_BASE_URL):
    """Rewrite all pacman mirrorlists to point exclusively to official repo.msys2.org."""
    mirror_dir = Path(msys_root) / "etc/pacman.d"
    mirror_dir.mkdir(parents=True, exist_ok=True)
    targets = {
        "mirrorlist.msys": f"Server = {repo_base_url}/msys/$arch/\n",
        "mirrorlist.mingw": f"Server = {repo_base_url}/mingw/$repo/\n",
        "mirrorlist.ucrt64": f"Server = {repo_base_url}/mingw/ucrt64/\n",
        "mirrorlist.mingw64": f"Server = {repo_base_url}/mingw/mingw64/\n",
        "mirrorlist.mingw32": f"Server = {repo_base_url}/mingw/mingw32/\n",
        "mirrorlist.clang32": f"Server = {repo_base_url}/mingw/clang32/\n",
        "mirrorlist.clang64": f"Server = {repo_base_url}/mingw/clang64/\n",
        "mirrorlist.clangarm64": f"Server = {repo_base_url}/mingw/clangarm64/\n",
    }
    for filename, content in targets.items():
        (mirror_dir / filename).write_text(content, encoding="utf-8", newline="\n")
    for existing in mirror_dir.glob("mirrorlist*"):
        if existing.is_file() and existing.name not in targets:
            content = (
                f"Server = {repo_base_url}/msys/$arch/\n"
                if existing.name.startswith("mirrorlist.msys")
                else f"Server = {repo_base_url}/mingw/$repo/\n"
            )
            existing.write_text(content, encoding="utf-8", newline="\n")


def _is_windows():
    return os.name == "nt"


def _msys_bash_cmd(msys_root, script):
    bash_exe = Path(msys_root) / ("usr/bin/bash.exe" if _is_windows() else "usr/bin/bash")
    return [str(bash_exe), "-leo", "pipefail", "-c", script]


def _to_msys_path(path):
    resolved = str(Path(path).resolve())
    if _is_windows():
        resolved = resolved.replace("\\", "/")
        if len(resolved) >= 2 and resolved[1] == ":":
            resolved = f"/{resolved[0].lower()}{resolved[2:]}"
    return resolved


def _kill_msys_processes(*, runner=subprocess.run):
    if _is_windows():
        runner(["taskkill", "/F", "/FI", "MODULES eq msys-2.0.dll"], check=False,
               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def _remove_path_retry(path, *, retries=5, delay=0.5):
    last_error = None
    for attempt in range(1, retries + 1):
        try:
            if not path.exists() and not path.is_symlink():
                return
            if path.is_dir() and not path.is_symlink():
                shutil.rmtree(path)
            else:
                path.unlink()
            return
        except (PermissionError, OSError) as exc:
            last_error = exc
            if attempt < retries:
                time.sleep(delay * attempt)
    raise OSError(f"failed to remove {path} after {retries} attempts: {last_error}") from last_error


def _clean_msys_caches(msys_root, *, retries=5, delay=0.5):
    root = Path(msys_root)
    pkg_cache = root / "var/cache/pacman/pkg"
    if pkg_cache.is_dir():
        for entry in list(pkg_cache.iterdir()):
            _remove_path_retry(entry, retries=retries, delay=delay)
    gnupg_dir = root / "etc/pacman.d/gnupg"
    if gnupg_dir.exists() or gnupg_dir.is_symlink():
        _remove_path_retry(gnupg_dir, retries=retries, delay=delay)


def prepare_base_env(base, dest, *, work_dir=None, opener=urlopen, runner=subprocess.run):
    validate_base(base)
    dest = Path(dest)
    require(dest.name == "msys64", f"destination must end in msys64, got {dest}")
    require(not dest.exists(), f"MSYS2 destination already exists: {dest}")
    with tempfile.TemporaryDirectory(dir=work_dir) as tmp:
        archive_path = Path(tmp) / base["filename"]
        _download_verified_base(base, archive_path, opener=opener)
        _extract_tar_zst(archive_path, dest.parent, runner=runner)
    require(dest.is_dir(), f"extraction did not produce {dest}")
    pin_mirrorlists(dest)
    return dest


def install_lock(lock, profile, dest, *, expected_recipe_version=None, work_dir=None,
                 opener=urlopen, runner=subprocess.run, max_workers=4):
    validate_lock(lock, expected_recipe_version=expected_recipe_version)
    require(profile in PROFILES, f"invalid profile {profile!r}")
    dest = Path(dest)
    require(dest.name == "msys64", f"destination must end in msys64, got {dest}")
    require(not dest.exists(), f"MSYS2 destination already exists: {dest}")

    prof = lock["profiles"][profile]
    delta_pkgs = prof["packages"]
    removed = prof["removed_base_packages"]

    msys_env = {**os.environ, "MSYSTEM": "UCRT64", "MSYS2_PATH_TYPE": "minimal", "CHERE_INVOKING": "1"}

    def run_bash(script, *, cwd=None, capture=False, extra_env=None, allow_failure=False):
        cmd = _msys_bash_cmd(dest, script)
        env = {**msys_env, **(extra_env or {})}
        proc = runner(cmd, cwd=cwd, env=env, check=False,
                      stdout=subprocess.PIPE if capture else None,
                      stderr=subprocess.PIPE if capture else None,
                      text=capture)
        if proc.returncode != 0 and not allow_failure:
            err = (proc.stderr or "") if capture else ""
            raise RuntimeError(f"MSYS2 command failed (rc={proc.returncode}): {script} {err}".strip())
        return proc

    with tempfile.TemporaryDirectory(dir=work_dir) as tmp:
        tmp_path = Path(tmp)
        base_archive = tmp_path / lock["base"]["filename"]
        _download_verified_base(lock["base"], base_archive, opener=opener)
        _extract_tar_zst(base_archive, dest.parent, runner=runner)
        require(dest.is_dir(), f"extraction did not produce {dest}")
        pin_mirrorlists(dest)

        pkg_dir = tmp_path / "pkgs"
        pkg_dir.mkdir()

        def fetch_one(pkg):
            pkg_path = pkg_dir / pkg["filename"]
            sig_path = pkg_dir / (pkg["filename"] + ".sig")
            _download_file(pkg["url"], pkg_path, opener=opener)
            actual = file_sha256(pkg_path)
            require(actual == pkg["sha256"],
                    f"SHA-256 mismatch for {pkg['filename']}: got {actual}, expected {pkg['sha256']}")
            _download_file(pkg["sig_url"], sig_path, opener=opener)
            require(sig_path.is_file() and sig_path.stat().st_size > 0,
                    f"missing or empty signature file for {pkg['filename']}")
            return pkg

        if delta_pkgs:
            with ThreadPoolExecutor(max_workers=max(1, min(max_workers, len(delta_pkgs)))) as pool:
                list(pool.map(fetch_one, delta_pkgs))

        # Initialize MSYS2 first-run environment and pacman keyring before strict signature checks.
        run_bash("exit 0")
        if not (dest / "etc/pacman.d/gnupg").is_dir():
            run_bash("pacman-key --init && pacman-key --populate msys2")

        orig_conf_path = dest / "etc/pacman.conf"
        require(orig_conf_path.is_file(), f"missing {orig_conf_path}")
        strict_conf = tmp_path / "strict-pacman.conf"
        strict_conf.write_text(make_strict_pacman_conf(orig_conf_path.read_text(encoding="utf-8")),
                               encoding="utf-8", newline="\n")
        strict_conf_msys = _to_msys_path(strict_conf)

        keyring_pkgs = [p for p in delta_pkgs if p["name"] == "msys2-keyring"]
        core_pkgs = [p for p in delta_pkgs if p["name"] in CORE_RUNTIME_PACKAGES and p["name"] != "msys2-keyring"]
        rest_pkgs = [p for p in delta_pkgs if p["name"] not in CORE_RUNTIME_PACKAGES]

        def pacman_u(items, *, needed=False):
            if not items:
                return
            names = " ".join(f"'{p['filename']}'" for p in items)
            flag = "--needed " if needed else ""
            run_bash(f"pacman -U --noconfirm {flag}--overwrite '*' --config \"$STRICT_CONF\" {names}",
                     cwd=pkg_dir, extra_env={"STRICT_CONF": strict_conf_msys})

        # Phase 1a: update keyring first so newly added signing keys are trusted before remaining packages.
        if keyring_pkgs:
            pacman_u(keyring_pkgs)
            run_bash("pacman-key --populate msys2")

        # Phase 1b: update core MSYS2 runtime packages and terminate any lingering msys-2.0.dll processes.
        if core_pkgs:
            pacman_u(core_pkgs)
            _kill_msys_processes(runner=runner)

        # Phase 2a: remove obsolete/replaced base packages still present.
        if removed:
            installed_proc = run_bash("pacman -Qq", capture=True)
            installed_now = set(installed_proc.stdout.splitlines())
            to_remove = [name for name in removed if name in installed_now]
            if to_remove:
                names = " ".join(f"'{name}'" for name in to_remove)
                run_bash(f"pacman -Rdd --noconfirm {names}")

        # Phase 2b: install remaining delta packages with strict LocalFileSigLevel = Required.
        if rest_pkgs:
            pacman_u(rest_pkgs, needed=True)

        # Post-install parity gate: exact canonical pacman -Q hash must match lockfile.
        final_proc = run_bash("pacman -Q", capture=True)
        actual_hash = sha(encode(normalize_packages(final_proc.stdout, profile, lock["recipe_version"])))
        require(actual_hash == prof["packages_hash"],
                f"post-install pacman -Q hash mismatch: got {actual_hash}, expected {prof['packages_hash']}")

    # Shut down GnuPG daemons and lingering MSYS2 processes so NTFS handles are released before cache cleanup.
    run_bash("gpgconf --homedir /etc/pacman.d/gnupg --kill all", allow_failure=True)
    _kill_msys_processes(runner=runner)
    _clean_msys_caches(dest)
    return {
        "installed": True,
        "profile": profile,
        "env_id": lock["env_id"],
        "lock_hash": prof["lock_hash"],
        "packages_hash": prof["packages_hash"],
        "cache_key": lock_cache_key(profile, prof["lock_hash"]),
    }


def _git_executable():
    for candidate in (
        shutil.which("git"),
        "/usr/bin/git",
        r"C:\Program Files\Git\cmd\git.exe",
        r"C:\Program Files\Git\bin\git.exe",
    ):
        if candidate and Path(candidate).is_file():
            return candidate
    return "git"


def fetch_lock_from_git(repo_url=CANONICAL_REPO_URL, branch=LOCK_BRANCH, *, commit_sha=None,
                        runner=subprocess.run):
    """Fetch and validate lock.json (+ history.json if present) from the metadata branch.

    Distinguishes confirmed branch absence (returns (None, None, None)) from git/network errors (raises).
    """
    git_bin = _git_executable() if runner is subprocess.run else "git"
    ref = f"refs/heads/{branch}"
    if commit_sha is not None:
        require(matches(SHA_RE, commit_sha), f"invalid lock commit SHA {commit_sha!r}")
        target = commit_sha
    else:
        ls = runner([git_bin, "ls-remote", "--", repo_url, ref],
                    stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=60)
        require(ls.returncode == 0, f"git ls-remote failed for {ref}: {ls.stderr.strip()}")
        lines = [line for line in ls.stdout.splitlines() if line.strip()]
        if not lines:
            return None, None, None
        require(len(lines) == 1, f"unexpected git ls-remote output for {ref}")
        parts = lines[0].split("\t")
        require(len(parts) == 2 and parts[1] == ref and matches(SHA_RE, parts[0]),
                f"malformed git ls-remote line: {lines[0]!r}")
        target = parts[0]

    with tempfile.TemporaryDirectory() as tmp:
        init = runner([git_bin, "-C", tmp, "init", "-q"],
                      stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=30)
        require(init.returncode == 0, f"git init failed: {init.stderr.strip()}")
        fetch = runner([git_bin, "-C", tmp, "fetch", "--depth=1", "--no-tags", "--", repo_url, target],
                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=120)
        require(fetch.returncode == 0, f"git fetch failed for {target}: {fetch.stderr.strip()}")
        rev = runner([git_bin, "-C", tmp, "rev-parse", "FETCH_HEAD"],
                     stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, timeout=30)
        require(rev.returncode == 0 and rev.stdout.strip() == target, "FETCH_HEAD mismatch")
        show_lock = runner([git_bin, "-C", tmp, "show", f"{target}:lock.json"],
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=False, timeout=30)
        require(show_lock.returncode == 0, f"missing lock.json in {target}: {show_lock.stderr.decode(errors='replace')}")
        lock = validate_lock(json.loads(show_lock.stdout, object_pairs_hook=unique))
        show_hist = runner([git_bin, "-C", tmp, "show", f"{target}:history.json"],
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=False, timeout=30)
        history = None
        if show_hist.returncode == 0:
            history = validate_history(json.loads(show_hist.stdout, object_pairs_hook=unique), lock)
        return target, lock, history


def dynamic_cache_reserve(rows):
    """Reserve the same missing main caches even when main CI cannot grant any uploads."""
    main_keys = [row["key"] for row in rows if row["ref"] == "refs/heads/main"]
    missing = {name: size for name, prefixes, size in NON_CCACHE_RESERVES
               if not any(key.startswith(prefixes) for key in main_keys)}
    return sum(missing.values()), tuple(missing)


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

    for name in ("read-lock", "validate-lock"):
        rl = commands.add_parser(name, help="validate lock.json (and optional history.json) and emit fields")
        rl.add_argument("--lock", type=Path, required=True)
        rl.add_argument("--history", type=Path)
        rl.add_argument("--expected-recipe-version", type=int)
        rl.add_argument("--allow-historical-recipe", action="store_true")

    commands.add_parser("resolve-base", help="resolve latest official msys2-base-x86_64 tarball and SHA-256")

    pb = commands.add_parser("prepare-base", help="download, verify, extract base tarball and pin repo.msys2.org")
    pb.add_argument("--base-version", required=True)
    pb.add_argument("--base-sha256", required=True)
    pb.add_argument("--dest", type=Path, required=True)

    gen = commands.add_parser("generate-lock", help="generate a single-profile lock candidate from clean discover")
    gen.add_argument("--profile", choices=PROFILES, required=True)
    gen.add_argument("--recipe-version", type=int)
    gen.add_argument("--base-version", required=True)
    gen.add_argument("--base-sha256", required=True)
    gen.add_argument("--base-inventory", type=Path, required=True)
    gen.add_argument("--final-inventory", type=Path, required=True)
    gen.add_argument("--pkg-cache-dir", type=Path, required=True)
    gen.add_argument("--sync-db-dir", type=Path, required=True)
    gen.add_argument("--require-sig-files", action="store_true")
    gen.add_argument("--output", type=Path, required=True)

    inst = commands.add_parser("install-lock", help="cold-reproduce pinned MSYS2 profile from repo.msys2.org")
    inst.add_argument("--lock", type=Path, required=True)
    inst.add_argument("--profile", choices=PROFILES, required=True)
    inst.add_argument("--dest", type=Path, required=True)
    inst.add_argument("--expected-recipe-version", type=int)

    cmp_cmd = commands.add_parser("compare-lock", help="merge and compare candidate lock against adopted lock")
    cmp_cmd.add_argument("--release-candidate", type=Path, required=True)
    cmp_cmd.add_argument("--control-candidate", type=Path, required=True)
    cmp_cmd.add_argument("--current-lock", type=Path)
    cmp_cmd.add_argument("--source-sha", required=True)
    cmp_cmd.add_argument("--output", type=Path)
    cmp_cmd.add_argument("--bootstrap", action="store_true")
    cmp_cmd.add_argument("--validate", action="store_true")
    cmp_cmd.add_argument("--fetch-failed", action="store_true")

    adopt = commands.add_parser("build-adopted-lock", help="build monotonic lock.json and history.json for adoption")
    adopt.add_argument("--candidate-lock", type=Path, required=True)
    adopt.add_argument("--current-lock", type=Path)
    adopt.add_argument("--current-history", type=Path)
    adopt.add_argument("--source-sha", required=True)
    adopt.add_argument("--published-at")
    adopt.add_argument("--bootstrap", action="store_true")
    adopt.add_argument("--output-lock", type=Path, required=True)
    adopt.add_argument("--output-history", type=Path, required=True)

    rb = commands.add_parser("plan-rollback", help="promote a retained generation to a new monotonic sequence")
    rb.add_argument("--current-lock", type=Path, required=True)
    rb.add_argument("--current-history", type=Path, required=True)
    rb.add_argument("--target-generation", required=True)
    rb.add_argument("--source-sha", required=True)
    rb.add_argument("--published-at")
    rb.add_argument("--output-lock", type=Path, required=True)
    rb.add_argument("--output-history", type=Path, required=True)

    guard = commands.add_parser("validate-adopt-guard", help="fail-closed check of main tip and live lock branch")
    guard.add_argument("--expected-main-sha", required=True)
    guard.add_argument("--live-main-sha", required=True)
    guard.add_argument("--base-commit", default="")
    guard.add_argument("--live-commit", default="")
    guard.add_argument("--base-sequence", type=int, required=True)
    guard.add_argument("--live-lock", type=Path)
    guard.add_argument("--live-history", type=Path)
    guard.add_argument("--candidate-lock", type=Path, required=True)
    guard.add_argument("--candidate-history", type=Path, required=True)
    guard.add_argument("--bootstrap", action="store_true")

    return cli


def execute(args):
    c = read_config(args.config)
    recipe = getattr(args, "recipe_version", None)
    if recipe is None:
        recipe = c["recipe_version"]
    cmd = args.command

    if cmd == "read-config":
        return config_outputs(c)

    if cmd == "normalize-packages":
        inventory = normalize_packages(args.input.read_text(encoding="utf-8"), args.profile, recipe)
        packages_hash = sha(encode(inventory))
        if args.expected_packages_hash is not None:
            require(packages_hash == args.expected_packages_hash, "installed packages differ from lockfile")
        if args.output:
            args.output.write_bytes(encode(inventory).encode())
        return {"packages_hash": packages_hash}

    if cmd in ("read-lock", "validate-lock"):
        if args.expected_recipe_version is not None:
            require(
                args.allow_historical_recipe or args.expected_recipe_version == c["recipe_version"],
                "mismatched --expected-recipe-version requires --allow-historical-recipe",
            )
            expected_recipe = args.expected_recipe_version
        elif args.allow_historical_recipe:
            expected_recipe = None
        else:
            expected_recipe = c["recipe_version"]
        lock = validate_lock(load(args.lock), expected_recipe_version=expected_recipe,
                             repo_base_url=c["repo_base_url"],
                             fallback_base_url=c["base_installer_fallback_base_url"])
        if args.history:
            validate_history(load(args.history), lock)
        return lock_outputs(lock)

    if cmd == "resolve-base":
        base = resolve_latest_base(repo_base_url=c["repo_base_url"],
                                   fallback_base_url=c["base_installer_fallback_base_url"])
        return {f"base_{k}": v for k, v in base.items()}

    if cmd == "prepare-base":
        base = build_base_entry(args.base_version, args.base_sha256,
                                repo_base_url=c["repo_base_url"],
                                fallback_base_url=c["base_installer_fallback_base_url"])
        prepare_base_env(base, args.dest)
        return {"prepared": True, "base_version": base["version"], "base_sha256": base["sha256"]}

    if cmd == "generate-lock":
        base = build_base_entry(args.base_version, args.base_sha256,
                                repo_base_url=c["repo_base_url"],
                                fallback_base_url=c["base_installer_fallback_base_url"])
        cand = generate_profile_lock(
            profile=args.profile,
            recipe_version=recipe,
            base=base,
            base_inventory_text=args.base_inventory.read_text(encoding="utf-8"),
            final_inventory_text=args.final_inventory.read_text(encoding="utf-8"),
            pkg_cache_dir=args.pkg_cache_dir,
            sync_db_dir=args.sync_db_dir,
            require_sig_files=args.require_sig_files,
        )
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_bytes((encode(cand) + "\n").encode("utf-8"))
        return {
            "profile": args.profile,
            "packages_hash": cand["data"]["packages_hash"],
            "lock_hash": cand["data"]["lock_hash"],
            "package_count": len(cand["data"]["packages"]),
            "removed_count": len(cand["data"]["removed_base_packages"]),
        }

    if cmd == "install-lock":
        lock = load(args.lock)
        return install_lock(lock, args.profile, args.dest,
                            expected_recipe_version=args.expected_recipe_version)

    if cmd == "compare-lock":
        require(not args.fetch_failed, "lock retrieval failed")
        current = validate_lock(load(args.current_lock)) if args.current_lock else None
        next_seq = 1 if current is None else current["sequence"] + 1
        candidate = merge_profile_candidates(
            load(args.release_candidate),
            load(args.control_candidate),
            sequence=next_seq,
            source_sha=args.source_sha,
        )
        result = compare_lock(current, candidate, bootstrap=args.bootstrap,
                              validate_mode=args.validate, fetch_failed=args.fetch_failed)
        if args.output:
            args.output.parent.mkdir(parents=True, exist_ok=True)
            args.output.write_bytes((encode(candidate) + "\n").encode("utf-8"))
        return result

    if cmd == "build-adopted-lock":
        current_lock = load(args.current_lock) if args.current_lock else None
        current_history = load(args.current_history) if args.current_history else None
        adopted, history = build_adopted_lock(
            load(args.candidate_lock),
            current_lock,
            current_history,
            source_sha=args.source_sha,
            retention_count=c["retention_count"],
            bootstrap=args.bootstrap,
            published_at=args.published_at,
        )
        args.output_lock.parent.mkdir(parents=True, exist_ok=True)
        args.output_history.parent.mkdir(parents=True, exist_ok=True)
        args.output_lock.write_bytes((encode(adopted) + "\n").encode("utf-8"))
        args.output_history.write_bytes((encode(history) + "\n").encode("utf-8"))
        return lock_outputs(adopted)

    if cmd == "plan-rollback":
        rolled, history = plan_rollback(
            load(args.current_lock),
            load(args.current_history),
            args.target_generation,
            source_sha=args.source_sha,
            retention_count=c["retention_count"],
            published_at=args.published_at,
        )
        args.output_lock.parent.mkdir(parents=True, exist_ok=True)
        args.output_history.parent.mkdir(parents=True, exist_ok=True)
        args.output_lock.write_bytes((encode(rolled) + "\n").encode("utf-8"))
        args.output_history.write_bytes((encode(history) + "\n").encode("utf-8"))
        return lock_outputs(rolled)

    if cmd == "validate-adopt-guard":
        live_lock = load(args.live_lock) if args.live_lock else None
        live_history = load(args.live_history) if args.live_history else None
        validate_adopt_guard(
            config=c,
            expected_main_sha=args.expected_main_sha,
            live_main_sha=args.live_main_sha,
            base_commit=args.base_commit,
            live_commit=args.live_commit,
            base_sequence=args.base_sequence,
            live_lock=live_lock,
            live_history=live_history,
            candidate_lock=load(args.candidate_lock),
            candidate_history=load(args.candidate_history),
            retention_count=c["retention_count"],
            bootstrap=args.bootstrap,
        )
        return {"adopt_allowed": True}

    raise ValueError(f"unknown command {cmd!r}")


def main():
    args = parser().parse_args()
    try:
        result = execute(args)
        print(encode(result))
        if output := os.environ.get("GITHUB_OUTPUT"):
            with open(output, "a", encoding="utf-8") as stream:
                for key, value in result.items():
                    print(f"{key}={value if isinstance(value, str) else encode(value)}", file=stream)
    except (KeyError, TypeError, ValueError, OSError, RuntimeError, tarfile.TarError, EOFError) as error:
        sys.exit(f"MSYS2 {args.command}: {error}")


if __name__ == "__main__":
    main()
