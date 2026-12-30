# SPDX-License-Identifier: MIT
"""A single zstd frame of canonical USTAR regular files, relative to CCACHE_DIR."""

import hashlib
import os
from pathlib import Path
import re
import stat
import subprocess
import tarfile
import tempfile
import time

from ci_msys2 import HEX, matches, require

MAX_MEMBERS = 100_000
SHARDS = r"(?:[0-9a-f]/){1,8}"
METADATA = SHARDS + r"(?:stats|CACHEDIR\.TAG)"


def is_object(name):
    # Newer ccache uses a 40-digit hex key, with shard digits either
    # included in the basename or split off into the directory names.
    return (matches(SHARDS + r"(?:[0-9a-v]{20,40}[MR]|[0-9a-f]{40})", name)
            or (matches(SHARDS + r"[0-9a-f]+", name) and len(name.replace("/", "")) == 40))


def sha256(path):
    with Path(path).open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def transient(name):
    return name in ("lock", "tmp") or name.endswith(".lock") or name.startswith("tmp.")


def header(name, size):
    item = tarfile.TarInfo(name)
    item.size = size
    return item


def pack_archive(root, path, cap, *, objects_only=False):
    root = Path(root)
    require(root.is_dir() and not root.is_symlink(), "missing cache directory")
    with Path(path).open("xb") as output, subprocess.Popen(
        ["zstd", "-q", "-c"], stdin=subprocess.PIPE, stdout=output
    ) as encoder:
        with encoder.stdin, tarfile.open(fileobj=encoder.stdin, mode="w|", format=tarfile.USTAR_FORMAT) as tar:
            for directory, dirs, files in os.walk(root):
                dirs[:] = sorted(d for d in dirs if not transient(d))
                for filename in sorted(files):
                    if transient(filename):
                        continue
                    src = Path(directory) / filename
                    name = src.relative_to(root).as_posix()
                    if not (is_object(name) or (not objects_only and matches(METADATA, name))):
                        continue
                    info = src.lstat()
                    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, "unsafe cache file")
                    with src.open("rb") as stream:
                        tar.addfile(header(name, info.st_size), stream)
        require(encoder.wait() == 0, "compression failed")
    digest = sha256(path)
    verify_archive(path, digest, cap, objects_only=objects_only)
    return dict(archive_sha256=digest, size_bytes=Path(path).stat().st_size)


def scan_tar(stream, length):
    # Parse exactly the format we produce. Do not interpret extension headers, links,
    # alternate path encodings or permissions, even on Python without extraction filters.
    seen = set()
    entries = []
    has_object = False
    while True:
        block = stream.read(512)
        require(len(block) == 512, "truncated tar")
        if not any(block):
            end = stream.tell() + 512
            require(length == ((end + 10239) // 10240) * 10240
                    and not any(stream.read()), "invalid tar terminator")
            require(has_object, "archive has no cache objects")
            return entries
        require(len(entries) < MAX_MEMBERS, "too many cache files")
        member = tarfile.TarInfo.frombuf(block, "ascii", "strict")
        name = member.name
        obj = is_object(name)
        require((obj or matches(METADATA, name)) and name not in seen and 0 <= member.size <= length
                and block == header(name, member.size).tobuf(tarfile.USTAR_FORMAT), "unsafe tar member")
        has_object |= obj and member.size > 0
        seen.add(name)
        entries.append((name, stream.tell(), member.size))
        stream.seek(member.size, os.SEEK_CUR)
        require(not any(stream.read(-member.size % 512)), "nonzero file padding")


def verify_archive(path, expected, cap, destination=None, *, objects_only=False, backdate_seconds=0):
    path = Path(path)
    require(isinstance(backdate_seconds, int) and not isinstance(backdate_seconds, bool) and backdate_seconds >= 0,
            "invalid backdate_seconds")
    require(0 < path.stat().st_size <= cap and matches(HEX, expected) and sha256(path) == expected,
            "archive size or SHA-256 mismatch")
    # zstd -d accepts concatenated frames, even empty and skippable ones.
    listing = subprocess.run(["zstd", "-lv", str(path.resolve())], capture_output=True, check=True)
    report = listing.stdout + listing.stderr
    require(re.search(rb"Zstandard Frames:\s*1\s", report) and b"Skippable" not in report,
            "expected one zstd frame")
    with tempfile.TemporaryFile() as raw:
        with path.open("rb") as source, subprocess.Popen(
            ["zstd", "-qdc", "-M64MB"], stdin=source, stdout=subprocess.PIPE
        ) as decoder:
            with decoder.stdout:
                while chunk := decoder.stdout.read(1024 * 1024):
                    require(raw.tell() + len(chunk) <= cap, "expanded archive exceeds cap")
                    raw.write(chunk)
            require(decoder.wait() == 0, "invalid zstd stream")
        length = raw.tell()
        raw.seek(0)
        entries = scan_tar(raw, length)
        if objects_only:
            for name, offset, size in entries:
                raw.seek(offset)
                # ccache v4 entry magic followed by the format and entry type.
                require(is_object(name) and size > 4 and raw.read(2) == b"\xcc\xac",
                        "expected only ccache objects")
        if destination is not None:
            destination = Path(destination)
            require(not destination.exists(), "destination already exists")
            restored_mtime = max(86400, int(time.time()) - backdate_seconds) if backdate_seconds else None
            with tempfile.TemporaryDirectory(dir=destination.parent) as staging:
                root = Path(staging) / "cache"
                for name, offset, size in entries:
                    target = root / name
                    target.parent.mkdir(parents=True, exist_ok=True)
                    raw.seek(offset)
                    with target.open("xb") as output:
                        while size:
                            chunk = raw.read(min(size, 1024 * 1024))
                            require(chunk, "truncated cache file")
                            output.write(chunk)
                            size -= len(chunk)
                    if restored_mtime is not None:
                        os.utime(target, (restored_mtime, restored_mtime))
                root.rename(destination)
        return dict(objects=sum(is_object(name) for name, _, _ in entries), expanded_bytes=length)
