#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Offline tests of compiler snapshots, CI provenance and the single tag switch."""

from contextlib import chdir, redirect_stdout
from datetime import datetime, timedelta, timezone
import hashlib
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest import mock
import zipfile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import ci_cache_policy as policy
import ci_ccache_archive as archive
import ci_ccache_oci as oci
import ci_ccache_publish as writer
import ci_msys2

CONFIG = oci.read_config()
LINUX = "linux-gcc-debug"
WINDOWS = "windows-mingw-release"
D1 = "sha256:" + "1" * 64
D2 = "sha256:" + "2" * 64
SHA = "a" * 40
NOW = datetime(2026, 9, 10, tzinfo=timezone.utc)
NAME = "0/a/" + "b" * 30 + "R"


def identity(preset=LINUX, source="ghcr"):
    result = dict(preset=preset, os="Linux", arch="X64", compiler_hash="1" * 12,
                  ccache_major_minor="4.10", format_epoch=1)
    if policy.PRESET_SPECS[preset][1]:
        result.update(os="Windows", msys2_source=source,
                      msys2_env_id_or_pkg_hash="b" * (16 if source == "ghcr" else 12))
    return result


def entry(preset=LINUX, number=10):
    return dict(compat=identity(preset), digest=D1, size_bytes=1000, archive_sha256="0" * 64,
                cpp_hash="3" * 16, source_sha=SHA, source_run_number=number, source_run_id=100 + number,
                run_attempt=1, publish_epoch=1, published_at="2026-09-10T00:00:00Z")


class Decisions(unittest.TestCase):
    def test_config(self):
        self.assertEqual(CONFIG, dict(schema=1, ccache_source="cache", publish_enabled=False,
                         publish_epoch=1, registry="ghcr.io/rahanahu/vehicle-sil-ccache-ci",
                         channel_tag="current", retention_count=3, refresh_age_days=5))
        self.assertEqual(CONFIG["refresh_age_days"], policy.DEFAULT_REFRESH_AGE_DAYS)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "config"
            for key, invalid in (("schema", True), ("schema", 2), ("ccache_source", "oci"),
                                 ("registry", CONFIG["registry"] + ":evil"), ("channel_tag", "other"),
                                 ("publish_enabled", 1), ("publish_epoch", 0), ("publish_epoch", 1.0),
                                 ("refresh_age_days", False), ("retention_count", 1), ("extra", True)):
                with self.subTest(key=key, value=invalid), self.assertRaises(ValueError):
                    path.write_text(json.dumps({**CONFIG, key: invalid}))
                    oci.read_config(path)
            path.write_text('{"schema":1,"schema":1}')
            with self.assertRaises(ValueError):
                oci.read_config(path)

    def test_thresholds_and_missing_vs_failed_lookup(self):
        cap = policy.PRESET_SPECS[LINUX][0]
        base = dict(identity=identity(), ref=oci.MAIN, ctest_filter="", entry=entry(), cacheable=1000,
                    misses=0, measured_zstd_bytes=cap, now=NOW)

        def decide(**delta):
            return oci.decide_upload(CONFIG, **{**base, **delta})

        for n, threshold in ((100, 20), (401, 21), (1000, 50), (2000, 60)):
            self.assertFalse(decide(cacheable=n, misses=threshold - 1))
            self.assertTrue(decide(cacheable=n, misses=threshold))
        self.assertTrue(decide(entry=None, status="missing"))
        self.assertTrue(decide(entry=None))
        self.assertFalse(decide(entry=None, status="unknown"))
        self.assertTrue(decide(entry=None, status="unknown", misses=50))
        self.assertTrue(decide(identity=dict(identity(), compiler_hash="2" * 12)))
        self.assertTrue(decide(now=NOW + timedelta(days=5)))
        self.assertFalse(decide(now=NOW + timedelta(days=5, seconds=-1)))
        for change in (dict(ref="refs/pull/1/merge"), dict(ctest_filter=" "), dict(cacheable=0),
                       dict(misses=-1), dict(misses=1001), dict(cacheable=True), dict(status="corrupt"),
                       dict(measured_zstd_bytes=cap + 1), dict(measured_zstd_bytes=-1)):
            self.assertFalse(decide(entry=None, **change))

    def test_zero_action_grants_do_not_deny_candidates(self):
        for status in (403, 500):
            plan = policy.plan_budget(repo=oci.REPO, ref=oci.MAIN, event="push", sha=SHA, token="test",
                                      remote_main_sha=SHA, http_get=lambda *_: (status, {}))
            self.assertEqual(plan.allow_map, {})
            self.assertTrue(oci.decide_upload(CONFIG, identity=identity(), ref=oci.MAIN, ctest_filter="",
                            cacheable=300, misses=200, measured_zstd_bytes=500))

    def test_compatibility(self):
        self.assertEqual(len(policy.PRESET_SPECS), 9)
        for preset in policy.PRESET_SPECS:
            snapshot = entry(preset)
            self.assertTrue(oci.check_compat(dict(snapshot, cpp_hash="c" * 16), identity(preset)))
            for k, v in (("compiler_hash", "a" * 12), ("arch", "ARM64"),
                         ("ccache_major_minor", "4.12"), ("format_epoch", 2)):
                self.assertFalse(oci.check_compat(snapshot, {**identity(preset), k: v}))
            if preset.startswith("windows"):
                legacy = identity(preset, "cache")
                self.assertTrue(oci.check_compat({"compat": legacy}, legacy))
                self.assertFalse(oci.check_compat(snapshot, legacy))
                self.assertFalse(oci.check_compat(snapshot, dict(identity(preset), msys2_env_id_or_pkg_hash="c" * 16)))
            else:
                self.assertFalse(any(k.startswith("msys2") for k in snapshot["compat"]))
        with mock.patch.dict(os.environ, CCACHE_PRESET=WINDOWS, RUNNER_OS="Windows", RUNNER_ARCH="X64",
                             COMPILER_HASH="1" * 12, MSYS2_SOURCE="ghcr", MSYS2_ID="a" * 16, ADOPTED_ID="b" * 16), \
                mock.patch.object(subprocess, "check_output", return_value="ccache version 4.10"):
            with self.assertRaisesRegex(ValueError, "unadopted"):
                oci.runner_identity()

    def test_writer_rechecks_adoption(self):
        settings = dict(ci_msys2.read_config(), ci_source="ghcr")
        with mock.patch.object(ci_msys2, "read_config", return_value=settings), mock.patch.object(oci, "Registry") as reg:
            writer.require_adopted_windows({LINUX: entry()})
            reg.assert_not_called()
            reg.return_value.channel.return_value = {"env_id": "b" * 16}
            writer.require_adopted_windows({WINDOWS: entry(WINDOWS)})
            reg.return_value.channel.return_value = {"env_id": "c" * 16}
            with self.assertRaisesRegex(ValueError, "no longer adopted"):
                writer.require_adopted_windows({WINDOWS: entry(WINDOWS)})

    def test_channel_preservation_guard_and_rollback(self):
        first = oci.build_channel_manifest(CONFIG, None, "", {p: entry(p) for p in policy.PRESET_SPECS})
        oci.validate_publish_guard(CONFIG, None, "", "", 0, first)
        change = {WINDOWS: dict(entry(WINDOWS, 13), digest=D2)}
        second = oci.build_channel_manifest(CONFIG, first, D1, change)
        self.assertEqual(second["presets"], {**first["presets"], **change})
        self.assertEqual((second["sequence"], second["source_run_number"]), (2, 13))
        oci.validate_publish_guard(CONFIG, first, D1, D1, 1, second)
        for digest, seq, candidate in ((D2, 1, second), (D1, 2, second), (D1, 1, dict(second, presets=change)),
                                       (D1, 1, dict(second, sequence=3)), (D1, 1, dict(second, publish_epoch=2))):
            with self.assertRaises(ValueError):
                oci.validate_publish_guard(CONFIG, first, digest, D1, seq, candidate)
        rollback = oci.plan_rollback(CONFIG, second, D2, D1, first)
        oci.validate_publish_guard(CONFIG, second, D2, D2, 2, rollback, D1, first)
        self.assertEqual(rollback["presets"], first["presets"])
        self.assertEqual((rollback["sequence"], rollback["source_run_number"]), (3, 13))
        for n in (9, 10, 12, 13):
            with self.assertRaises(ValueError):
                oci.build_channel_manifest(CONFIG, rollback, D1, {LINUX: entry(LINUX, n)})
        fourth = oci.build_channel_manifest(CONFIG, rollback, "sha256:" + "4" * 64, {LINUX: entry(LINUX, 14)})
        self.assertEqual([g["sequence"] for g in fourth["history"]], [3, 2])
        with self.assertRaises(ValueError):
            oci.plan_rollback(CONFIG, fourth, D2, D1, first)
        with self.assertRaises(ValueError):
            oci.build_channel_manifest(CONFIG, first, D1, {LINUX: dict(entry(LINUX, 11), publish_epoch=2)})

    def test_restore_failure_and_read_only_seed(self):
        with tempfile.TemporaryDirectory() as tmp, chdir(tmp), redirect_stdout(io.StringIO()):
            dest = Path.cwd() / ".ccache"
            registry = mock.Mock()
            for status, item, error, seed, corrupt in (
                ("missing", None, None, True, False), ("ok", entry(), None, True, False),
                ("unknown", None, None, False, False), ("corrupt", None, None, False, True),
                ("ok", entry(WINDOWS), ValueError("bad hash"), False, True),
                ("ok", entry(WINDOWS), subprocess.TimeoutExpired("oras", 2), False, False),
            ):
                dest.mkdir(exist_ok=True)
                (dest / "partial").touch()
                registry.snapshot.side_effect = error
                with mock.patch.object(oci.time, "sleep"):
                    result = oci.restore(registry, identity(WINDOWS), status, item, dest)
                self.assertEqual(result, dict(seed_allowed=seed, ccache_restore_corrupt=corrupt))
                self.assertEqual(list(dest.iterdir()), [])
            self.assertFalse(oci.restore(registry, identity(WINDOWS, "cache"), "missing", None, dest)["seed_allowed"])

    def test_fetch_failures_are_not_bootstrap(self):
        registry = oci.Registry(CONFIG)
        absent = subprocess.CalledProcessError(1, ["oras"], stderr=b"Error: not found\n")
        down = subprocess.CalledProcessError(1, ["oras"], stderr=b"HTTP 503")
        with mock.patch.object(registry, "run", side_effect=[absent, down]), self.assertRaises(type(down)):
            registry.resolve()
        with mock.patch.object(registry, "run", side_effect=down), mock.patch.object(oci.time, "sleep"):
            self.assertEqual(oci.resolve_channel(registry), dict(channel_json={}, channel_status="unknown"))
        with mock.patch.object(registry, "run", side_effect=[absent, b"old\n"]):
            self.assertEqual(registry.resolve(), "")

    def test_anonymous_layout_keeps_local_transport(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(subprocess, "run") as run:
            layout = Path(tmp).resolve() / "layout"
            registry = oci.Registry(CONFIG, layout=layout, anonymous=True)
            registry.run("resolve", registry.tagged("current"))
            self.assertEqual(run.call_args.kwargs["cwd"], layout.parent)
            self.assertEqual(run.call_args.args[0][:-1],
                             ["oras", "resolve", "layout:current", "--oci-layout", "--registry-config"])


@unittest.skipUnless(shutil.which("zstd"), "requires zstd")
class Archives(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.cache = self.root / "original"
        self.path = self.root / oci.ARCHIVE
        self.dest = self.root / "restored"
        (self.cache / NAME).parent.mkdir(parents=True)
        (self.cache / NAME).write_bytes(b"a" * 300)
        self.cap = 1000000

    def test_clean_round_trip(self):
        objects = {NAME: b"a" * 300, "b/0/" + "u" * 30 + "M": b"manifest",
                   "c/7/" + "f" * 38: b"split hex key", "d/9/" + "0" * 40: b"full hex key",
                   "f/stats": b"stats", "0/CACHEDIR.TAG": b"tag"}
        for name, data in objects.items():
            path = self.cache / name
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        for name in ("lock/0", "a/lock", "tmp/x", "a/tmp.xx", "tmp.123", "a/b.lock", "ccache.conf"):
            path = self.cache / name
            path.parent.mkdir(exist_ok=True)
            path.touch()
        result = archive.pack_archive(self.cache, self.path, self.cap)
        archive.verify_archive(self.path, result["archive_sha256"], self.cap, self.dest)
        self.assertEqual({p.relative_to(self.dest).as_posix(): p.read_bytes()
                          for p in self.dest.rglob("*") if p.is_file()}, objects)

    def test_metadata_alone_cannot_make_a_snapshot(self):
        (self.cache / NAME).unlink()
        (self.cache / "0/stats").write_bytes(b"stats")
        (self.cache / "0/CACHEDIR.TAG").touch()
        with self.assertRaisesRegex(ValueError, "no cache objects"):
            archive.pack_archive(self.cache, self.path, self.cap)

    def test_reject_invalid_before_extraction(self):
        def tar(name=NAME, kind=tarfile.REGTYPE, copies=1):
            raw = io.BytesIO()
            with tarfile.open(fileobj=raw, mode="w", format=tarfile.USTAR_FORMAT) as stream:
                for _ in range(copies):
                    member = tarfile.TarInfo(name)
                    member.type = kind
                    member.size = 1
                    stream.addfile(member, io.BytesIO(b"x"))
            return raw.getvalue()

        def compress(data):
            return subprocess.check_output(["zstd", "-qc"], input=data)

        valid = compress(tar())
        self.path.write_bytes(valid)
        archive.verify_archive(self.path, archive.sha256(self.path), self.cap)
        cases = {"duplicate": compress(tar(copies=2)), "truncated": valid[:-4], "raw": tar(),
                 "trailing": valid + b"tail", "second frame": valid + compress(b""),
                 "skippable": valid + bytes.fromhex("502a4d1800000000"),
                 "extra tar": compress(tar() + tar()), "extra padding": compress(tar() + bytes(512)),
                 "missing terminator": compress(tar()[:1024]), "bad header": compress(b"X" + tar()[1:])}
        for name in ("../" + NAME, "/" + NAME, "a/../" + NAME, "C:foo", "ccache.conf", "0/lock", "a\\stats",
                     "0/a/" + "f" * 39, "0/a/" + "A" * 40, "0/a/" + "z" * 38, "a/unknown"):
            cases[name] = compress(tar(name))
        for kind in (tarfile.SYMTYPE, tarfile.LNKTYPE, tarfile.FIFOTYPE, tarfile.CHRTYPE, tarfile.BLKTYPE,
                     tarfile.DIRTYPE, tarfile.XHDTYPE):
            cases[kind] = compress(tar(kind=kind))
        for label, data in cases.items():
            self.path.write_bytes(data)
            with self.subTest(label=label), self.assertRaises(oci.ERRORS):
                archive.verify_archive(self.path, archive.sha256(self.path), self.cap, self.dest)
            self.assertFalse(self.dest.exists())
        self.path.write_bytes(valid)
        for digest, cap in (("0" * 64, self.cap), (archive.sha256(self.path), 5), (archive.sha256(self.path), 1024)):
            with self.assertRaises(ValueError):
                archive.verify_archive(self.path, digest, cap, self.dest)
        with mock.patch.object(archive, "MAX_MEMBERS", 0), self.assertRaises(ValueError):
            archive.verify_archive(self.path, archive.sha256(self.path), self.cap)

    def test_validate_local(self):
        result = oci.validate_local()
        self.assertTrue(result["verified"])
        if all(shutil.which(tool) for tool in ("ccache", "gcc", "g++")):
            self.assertTrue(result["compiler_tested"])

    @unittest.skipUnless(shutil.which("ccache"), "requires ccache")
    def test_candidate_cli_and_metadata(self):
        config = self.root / "config.json"
        config.write_text(json.dumps(dict(CONFIG, publish_enabled=True)))
        output = self.root / "outputs"
        command = [sys.executable, "-S", str(ROOT / "scripts/ci_ccache_oci.py"), "--config", str(config)]
        env = dict(os.environ, GITHUB_OUTPUT=str(output), CCACHE_DIR=str(self.cache),
                   CCACHE_PRESET=LINUX, CHANNEL_JSON="{}", CHANNEL_STATUS="missing",
                   COMPILER_HASH="a" * 12, RUNNER_OS="Linux", RUNNER_ARCH="X64",
                   CPP_HASH="c" * 16, GITHUB_SHA=SHA, GITHUB_RUN_ID="110", GITHUB_RUN_NUMBER="10",
                   GITHUB_REPOSITORY=oci.REPO, GITHUB_REF=oci.MAIN, GITHUB_EVENT_NAME="push",
                   GITHUB_RUN_ATTEMPT="1", RESTORE_CORRUPT="false", CTEST_FILTER="",
                   CACHEABLE="100", MISSES="0", ZSTD_BYTES="500", PUBLISH_EPOCH="1")

        def run(*args, **overrides):
            return json.loads(subprocess.check_output(command + list(args), cwd=self.root, env={**env, **overrides}))

        for overrides in ({"GITHUB_EVENT_NAME": "pull_request"}, {"GITHUB_REPOSITORY": "fork/repo"},
                          {"GITHUB_RUN_ATTEMPT": "2"}, {"RESTORE_CORRUPT": "true"}, {"CTEST_FILTER": "abc"},
                          {"PUBLISH_EPOCH": "2"}):
            self.assertFalse(run("decide-upload", **overrides)["should_upload"])
        self.assertTrue(run("decide-upload")["should_upload"])
        self.assertTrue(run("pack-archive", "--candidate")["packed"])
        candidate = self.root / "ccache-candidate"
        meta = oci.validate_entry(LINUX, oci.load(candidate / "metadata.json"), staged=False)
        self.assertEqual(meta["source_run_id"], 110)
        self.assertEqual(meta["archive_sha256"], archive.sha256(candidate / oci.ARCHIVE))
        self.assertIn("should_upload=true", output.read_text())

    def test_download_verifies_metadata_and_archive(self):
        data = archive.pack_archive(self.cache, self.path, self.cap)
        expected = dict(entry(), **data)
        del expected["published_at"], expected["digest"]
        plan = dict(sha=SHA, number=10, run_id=110, epoch=1)

        def serve(endpoint, output):
            self.assertEqual(endpoint, "artifacts/9/zip")
            with zipfile.ZipFile(output, "w") as package:
                package.writestr("metadata.json", json.dumps({**expected, **overrides}))
                package.write(self.path, oci.ARCHIVE)

        with mock.patch.object(writer, "api", side_effect=serve):
            overrides = {}
            self.assertEqual(writer.download(self.root / "good", LINUX, 9, plan), expected)
            for k, v in (("source_sha", "b" * 40), ("source_run_id", 11), ("run_attempt", 2),
                         ("compat", identity(WINDOWS)), ("publish_epoch", 2), ("archive_sha256", "c" * 64)):
                overrides = {k: v}
                with self.subTest(key=k), self.assertRaises(ValueError):
                    writer.download(self.root / k, LINUX, 9, plan)

    @unittest.skipUnless(shutil.which("oras") and not os.getenv("GITHUB_ACTIONS"), "optional local ORAS layout")
    def test_local_oci_layout_publication_and_rollback(self):
        if os.name != "nt":
            self.root = self.root / "dir:with-colon"
            self.root.mkdir()
        registry = oci.Registry(CONFIG, layout=self.root / "layout")
        # Start with an unrelated tag so absence can be proved on a real OCI layout.
        (self.root / "fixture").write_text("fixture")
        writer.stage(registry, self.root / "fixture", "fixture")

        def download(directory, preset, artifact_id, plan):
            directory.mkdir()
            info = archive.pack_archive(self.cache, directory / oci.ARCHIVE, self.cap)
            meta = dict(entry(preset, plan["number"]), **info)
            if preset == WINDOWS:
                package_hash = ci_msys2.config_outputs(ci_msys2.read_config())["release_pkg_hash"]
                meta["compat"] = dict(identity(WINDOWS, "cache"), msys2_env_id_or_pkg_hash=package_hash)
            del meta["digest"], meta["published_at"]
            return meta

        def publish(number, preset=None, target=None, guard=lambda: None):
            root = self.root / str(number)
            root.mkdir()
            plan = dict(number=number, epoch=1, artifacts={preset: 123})
            if target:
                plan["target"] = target
            settings = dict(ci_msys2.read_config(), ci_source="cache")
            with mock.patch.object(ci_msys2, "read_config", return_value=settings), \
                    mock.patch.dict(os.environ, GITHUB_RUN_ID=str(number), GITHUB_RUN_ATTEMPT="1",
                                 GITHUB_STEP_SUMMARY=""), mock.patch.object(writer, "download", side_effect=download):
                writer.publish(registry, CONFIG, plan, root, guard)
            return registry.resolve()

        first = publish(1, LINUX)
        second = publish(2, WINDOWS)
        self.assertEqual(set(registry.channel(second)["presets"]), {LINUX, WINDOWS})
        with self.assertRaisesRegex(ValueError, "changed"):
            publish(3, LINUX, guard=mock.Mock(side_effect=[None, None, ValueError("changed")]))
        self.assertEqual(registry.resolve(), second)
        digest = publish(4, target=first)
        if shutil.which("skopeo"):
            raw = subprocess.check_output(["skopeo", "inspect", "--raw", f"oci:{registry.repo}:current"],
                                          cwd=self.root)
            self.assertEqual(digest, "sha256:" + hashlib.sha256(raw).hexdigest())
        rolled = registry.channel(digest)
        self.assertEqual(rolled["presets"], registry.channel(first)["presets"])
        self.assertEqual(rolled["source_run_number"], 2)
        self.assertEqual(rolled["sequence"], 3)


class PublisherBoundaries(unittest.TestCase):
    def test_live_config_requires_canonical_main_tip(self):
        with mock.patch.dict(os.environ, GITHUB_REPOSITORY=oci.REPO, GITHUB_REF=oci.MAIN), \
                mock.patch.object(writer, "git") as git:
            remote = f"{SHA}\t{oci.MAIN}"
            git.side_effect = [SHA, SHA, remote]
            self.assertEqual(writer.live_config(), (SHA, CONFIG))
            self.assertEqual(git.call_args_list, [mock.call("rev-parse", "HEAD"),
                             mock.call("rev-parse", "origin/main"), mock.call("ls-remote", "origin", oci.MAIN)])
            for env, origin, live in (({"GITHUB_REPOSITORY": "fork/repo"}, SHA, remote),
                                      ({"GITHUB_REF": "refs/heads/other"}, SHA, remote),
                                      ({}, "b" * 40, remote), ({}, SHA, "b" * 40 + "\t" + oci.MAIN)):
                with self.subTest(env=env, origin=origin, live=live), mock.patch.dict(os.environ, env), \
                        self.assertRaises(ValueError):
                    git.side_effect = [SHA, origin, live]
                    writer.live_config()
            git.side_effect = [SHA, SHA, subprocess.CalledProcessError(1, ["git", "ls-remote"])]
            with self.assertRaises(subprocess.CalledProcessError):
                writer.live_config()

    def test_main_rechecks_preflight_before_and_during_publication(self):
        plan = dict(head=SHA, epoch=1, artifacts={LINUX: 35})
        changed = dict(plan, artifacts={LINUX: 36})
        with mock.patch.object(sys, "argv", ["publisher", "publish"]), \
                mock.patch.dict(os.environ, PUBLISH_PLAN=json.dumps(plan)), \
                mock.patch.object(writer, "preflight") as check, mock.patch.object(writer, "publish") as publish:
            for result in ({}, changed):
                with self.subTest(result=result), self.assertRaisesRegex(ValueError, "changed"):
                    check.return_value = result
                    writer.main()
                publish.assert_not_called()
            check.reset_mock()
            check.side_effect = [plan, plan, changed]
            writer.main()
            publish.assert_called_once()
            self.assertEqual(check.call_count, 1)
            guard = publish.call_args.args[-1]
            guard()
            with self.assertRaisesRegex(ValueError, "changed"):
                guard()
            self.assertEqual(check.call_count, 3)

    def test_candidate_stream_is_bounded_even_if_zip_size_is_wrong(self):
        for actual, error in ((10000, "oversized"), (4000, "truncated")):
            with self.subTest(actual=actual), tempfile.TemporaryDirectory() as tmp, \
                    mock.patch.object(writer, "api"), mock.patch.object(zipfile, "ZipFile") as zip_file:
                package = zip_file.return_value.__enter__.return_value
                package.namelist.return_value = [oci.ARCHIVE, "metadata.json"]
                package.getinfo.return_value.file_size = 4096
                package.open.return_value = io.BytesIO(b"x" * actual)
                dest = Path(tmp) / "candidate"
                with self.assertRaisesRegex(ValueError, error):
                    writer.download(dest, LINUX, 35, {})
                self.assertLessEqual((dest / "metadata.json").stat().st_size, 4096)

    def test_publication_guards_and_bootstrap_without_oras(self):
        first = oci.build_channel_manifest(CONFIG, None, "", {WINDOWS: entry(WINDOWS)})
        staged = "sha256:" + "3" * 64
        tag = "stage-101-1-channel"
        plan = dict(number=11, epoch=1, artifacts={LINUX: 35})
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(
                os.environ, GITHUB_RUN_ID="101", GITHUB_RUN_ATTEMPT="1", GITHUB_STEP_SUMMARY=""), \
                mock.patch.object(writer, "summary"), mock.patch.object(writer, "download") as download:
            root = Path(tmp)
            registry = oci.Registry(CONFIG)
            registry.snapshot = mock.Mock()
            registry.channel = lambda digest: oci.load(root / oci.CHANNEL) if digest == staged else first
            calls = []

            def run(*args, **kwargs):
                if args[0] == "push":
                    kind = "channel" if args[1].endswith("-channel") else "snapshot"
                    calls.append(kind)
                    return json.dumps({"digest": staged if kind == "channel" else D2}).encode()
                if args[:2] == ("repo", "tags"):
                    calls.append("tags")
                    return tags.encode()
                self.assertEqual(args, ("tag", f"{registry.repo}@{staged}", "current"))
                calls.append("switch")

            registry.run = run

            def attempt(base="", live="", fail_at=0):
                calls.clear()
                registry.resolve = mock.Mock(side_effect=[base, live])
                download.return_value = entry(number=11)

                def guard():
                    calls.append("guard")
                    if calls.count("guard") == fail_at:
                        raise ValueError("stale main")

                writer.publish(registry, CONFIG, plan, root, guard)

            tags = tag + "\n"
            expected = ["guard", "snapshot", "guard", "channel", "guard"]
            for n in (1, 2, 3):
                with self.subTest(guard=n), self.assertRaisesRegex(ValueError, "stale main"):
                    attempt(fail_at=n)
                self.assertEqual(calls, expected[:2 * n - 1])
            with self.assertRaisesRegex(ValueError, "live channel changed"):
                attempt(D1, D2)
            self.assertEqual(calls, expected)
            attempt(D1, D1)
            self.assertEqual(calls, [*expected, "switch"])
            for tags in ("", "other\n", tag + "\ncurrent\n"):
                with self.subTest(tags=tags), self.assertRaisesRegex(ValueError, "bootstrap"):
                    attempt()
                self.assertEqual(calls, [*expected, "tags"])
            tags = tag + "\n"
            attempt()
            self.assertEqual(calls, [*expected, "tags", "switch"])


class Provenance(unittest.TestCase):
    def setUp(self):
        self.workflow = dict(id=15, path=writer.WORKFLOW)
        self.run_data = dict(status="completed", id=100, workflow_id=15, path=writer.WORKFLOW, event="push", head_branch="main",
                             head_repository=dict(full_name=oci.REPO, id=123), head_sha=SHA, conclusion="success",
                             run_number=17, run_attempt=1, created_at="2026-09-01T00:00:00Z")
        self.jobs = [dict(id=n, name=name, run_id=100, head_sha=SHA, conclusion="success", run_attempt=1)
                     for n, name in enumerate(sorted(writer.CHECKS), 1)]
        self.artifact = dict(id=35, name=writer.PREFIX + LINUX, expired=False, size_in_bytes=123,
                             workflow_run=dict(id=100, head_sha=SHA, head_branch="main", head_repository_id=123))
        self.runs = [self.run_data]
        self.event = {"workflow_run": self.run_data.copy()}
        self.settings = dict(CONFIG, publish_enabled=True)
        self.enterContext(mock.patch.dict(os.environ, GITHUB_EVENT_NAME="workflow_run", GITHUB_EVENT_PATH="event",
                                          GITHUB_SHA=SHA))
        self.enterContext(mock.patch.object(writer, "load", return_value=self.event))
        self.enterContext(mock.patch.object(writer, "live_config", return_value=(SHA, self.settings)))
        self.git = self.enterContext(mock.patch.object(writer, "git"))
        self.api = self.enterContext(mock.patch.object(writer, "api", side_effect=self.response))

    def response(self, endpoint):
        if endpoint == "workflows/ci.yml":
            return self.workflow
        if endpoint == "runs/100":
            return self.run_data
        if endpoint.startswith("runs/100/attempts/1/jobs?"):
            return dict(total_count=len(self.jobs), jobs=self.jobs)
        if endpoint.startswith("runs/100/artifacts?"):
            return dict(total_count=1, artifacts=[self.artifact])
        if endpoint.startswith("workflows/15/runs?branch=main&event=push&status=success"):
            return dict(total_count=len(self.runs), workflow_runs=self.runs)
        self.fail(endpoint)

    def test_default_and_empty_batch(self):
        self.settings["publish_enabled"] = False
        self.assertEqual(writer.preflight(), {})
        self.api.assert_not_called()
        self.settings["publish_enabled"] = True
        self.assertEqual(writer.preflight()["artifacts"], {LINUX: 35})
        self.git.assert_called_once_with("merge-base", "--is-ancestor", SHA, "origin/main")
        self.artifact["expired"] = True
        self.assertEqual(writer.preflight(), {})

    def test_reject_wrong_run_checks_artifacts_and_newer_success(self):
        with self.subTest(source="workflow lookup"), mock.patch.dict(self.workflow, path="other.yml"), \
                self.assertRaisesRegex(ValueError, "unexpected workflow path"):
            writer.preflight()
        for key, value in (("status", "in_progress"), ("status", None), ("workflow_id", 14), ("path", "other.yml"), ("head_branch", "other"),
                           ("head_repository", {"full_name": "fork/repo"}), ("event", "pull_request"),
                           ("conclusion", "failure"), ("run_attempt", 2), ("head_sha", "c" * 40)):
            with self.subTest(key=key), mock.patch.dict(self.run_data, {key: value}), self.assertRaises(ValueError):
                writer.preflight()
        for job in self.jobs:
            with mock.patch.dict(job, conclusion="failure"), self.assertRaises(ValueError):
                writer.preflight()
        for k, value in (("id", 999), ("head_sha", "c" * 40), ("head_repository_id", 321)):
            with mock.patch.dict(self.artifact["workflow_run"], {k: value}), self.assertRaises(ValueError):
                writer.preflight()
        self.runs.append(dict(self.run_data, id=101, run_number=18))
        self.assertEqual(writer.preflight(), {})

    def test_manual_paths(self):
        os.environ["GITHUB_EVENT_NAME"] = "workflow_dispatch"
        self.event["inputs"] = dict(action="validate")
        self.assertEqual(writer.preflight(), {})
        self.api.assert_not_called()
        self.event["inputs"] = dict(action="rollback", target_digest="@" + D1)
        self.assertEqual(writer.preflight()["target"], D1)
        with mock.patch.dict(os.environ, GITHUB_SHA="c" * 40), self.assertRaises(ValueError):
            writer.preflight()
        self.event["inputs"] = dict(action="publish-from-run", run_id="100")
        self.assertEqual(writer.preflight()["number"], 17)

    def test_permissions(self):
        workflow = (ROOT / ".github/workflows/ccache-publish.yml").read_text(encoding="utf-8")
        before, after = workflow.split("\n  publish:\n")
        self.assertNotIn("packages:", before)
        self.assertEqual(after.count("packages: write"), 1)
        self.assertIn("if: needs.preflight.outputs.should_publish == 'true'", after)
        self.assertIn("ref: refs/heads/main", before)
        self.assertNotIn("actions: write", workflow)
        self.assertIn('workflows: ["ci"]', before)


if __name__ == "__main__":
    unittest.main()
