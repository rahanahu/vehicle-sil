#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Offline tests of compiler snapshots, CI provenance and the single tag switch."""

from contextlib import chdir, redirect_stdout
import base64
import email.message
import hashlib
import http.client
import http.server
import io
import json
import os
from pathlib import Path
import shutil
import ssl
import subprocess
import sys
import tarfile
import tempfile
import threading
import time
import unittest
from unittest import mock
import urllib.parse
import zipfile

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import ci_cache_policy as policy
import ci_ccache_archive as archive
import ci_ccache_oci as oci
import ci_ccache_publish as writer
import ci_msys2

CONFIG = oci.read_config()
BOOTSTRAP_CONFIG = dict(CONFIG, ccache_source="cache")
LINUX = "linux-gcc-debug"
WINDOWS = "windows-mingw-release"
D1 = "sha256:" + "1" * 64
D2 = "sha256:" + "2" * 64
SHA = "a" * 40
NAME = "0/a/" + "b" * 30 + "R"


def identity(preset=LINUX, source="lockfile"):
    result = dict(preset=preset, os="Linux", arch="X64", compiler_hash="1" * 12,
                  ccache_major_minor="4.10", format_epoch=1)
    if policy.PRESET_SPECS[preset][1]:
        result.update(os="Windows", msys2_source=source,
                      msys2_env_id_or_pkg_hash="b" * (16 if source == "lockfile" else 12))
    return result


def entry(preset=LINUX, number=10):
    return dict(compat=identity(preset), digest=D1, size_bytes=1000, archive_sha256="0" * 64,
                cpp_hash="3" * 16, source_sha=SHA, source_run_number=number, source_run_id=100 + number,
                run_attempt=1, publish_epoch=1, published_at="2026-09-10T00:00:00Z")


class Decisions(unittest.TestCase):
    def test_config(self):
        self.assertEqual(CONFIG, dict(schema=1, ccache_source="ghcr", publish_enabled=True,
                         publish_epoch=1, registry="ghcr.io/rahanahu/vehicle-sil-ccache-ci",
                         channel_tag="current", retention_count=3))
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "config"
            for key, invalid in (("schema", True), ("schema", 2), ("ccache_source", "oci"),
                                 ("registry", CONFIG["registry"] + ":evil"), ("channel_tag", "other"),
                                 ("publish_enabled", 1), ("publish_epoch", 0), ("publish_epoch", 1.0),
                                 ("refresh_age_days", 5), ("retention_count", 1), ("extra", True)):
                with self.subTest(key=key, value=invalid), self.assertRaises(ValueError):
                    path.write_text(json.dumps({**CONFIG, key: invalid}))
                    oci.read_config(path)
            path.write_text('{"schema":1,"schema":1}')
            with self.assertRaises(ValueError):
                oci.read_config(path)

    def test_only_three_update_triggers(self):
        cap = policy.PRESET_SPECS[LINUX][0]
        old = dict(entry(), published_at="2000-01-01T00:00:00Z")
        base = dict(identity=identity(), ref=oci.MAIN, ctest_filter="", entry=old, cacheable=1000,
                    current_cpp_hash=old["cpp_hash"], status="ok", misses=0, measured_zstd_bytes=cap)

        def decide(**delta):
            return oci.decide_upload(**{**base, **delta})

        for changed in (False, True):
            for misses in (0, 1, 4, 100, 1000):
                for status in ("ok", "corrupt", "unknown", "unavailable"):
                    cpp = "4" * 16 if changed else old["cpp_hash"]
                    with self.subTest(changed=changed, misses=misses, status=status):
                        self.assertEqual(decide(current_cpp_hash=cpp, misses=misses, status=status),
                                         status == "ok" and changed and misses >= 1)
                        self.assertEqual(decide(entry=None, status=status, misses=misses), status == "ok")
                        self.assertEqual(decide(identity=dict(identity(), compiler_hash="2" * 12),
                                                status=status, misses=misses), status == "ok")
        self.assertTrue(decide(entry=None, status="missing"))
        self.assertFalse(decide(status="missing"))
        self.assertFalse(decide(current_cpp_hash="", misses=1))
        for change in (dict(ref="refs/pull/1/merge"), dict(ctest_filter=" "), dict(cacheable=0),
                       dict(misses=-1), dict(misses=1001), dict(cacheable=True), dict(status="corrupt"),
                       dict(measured_zstd_bytes=cap + 1), dict(measured_zstd_bytes=-1)):
            self.assertFalse(decide(entry=None, **change))

    def test_zero_action_grants_do_not_deny_candidates(self):
        for status in (403, 500):
            plan = policy.plan_budget(repo=oci.REPO, ref=oci.MAIN, event="push", sha=SHA, token="test",
                                      remote_main_sha=SHA, msys2_env_id="a" * 16,
                                      msys2_lock_hashes={"release": "1" * 64, "control": "2" * 64},
                                      http_get=lambda *_: (status, {}))
            self.assertEqual(plan.allow_map, {})
            self.assertEqual(plan.reason, "api-error")
            self.assertTrue(oci.decide_upload(identity=identity(), ref=oci.MAIN, ctest_filter="",
                            current_cpp_hash="4" * 16, status="ok", entry=entry(),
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
                             COMPILER_HASH="1" * 12, MSYS2_SOURCE="lockfile", MSYS2_ID="a" * 16, ADOPTED_ID="b" * 16), \
                mock.patch.object(subprocess, "check_output", return_value="ccache version 4.10"):
            with self.assertRaisesRegex(ValueError, "unadopted"):
                oci.runner_identity()

    def test_writer_rechecks_adoption(self):
        settings = dict(ci_msys2.read_config(), ci_source="lockfile")
        with mock.patch.object(ci_msys2, "read_config", return_value=settings), \
                mock.patch.object(ci_msys2, "fetch_lock_from_git") as fetch:
            writer.require_adopted_windows({LINUX: entry()})
            fetch.assert_not_called()
            fetch.return_value = (SHA, {"env_id": "b" * 16}, None)
            writer.require_adopted_windows({WINDOWS: entry(WINDOWS)})
            fetch.return_value = (SHA, {"env_id": "c" * 16}, None)
            with self.assertRaisesRegex(ValueError, "no longer adopted"):
                writer.require_adopted_windows({WINDOWS: entry(WINDOWS)})
            fetch.return_value = (None, None, None)
            with self.assertRaisesRegex(ValueError, "missing"):
                writer.require_adopted_windows({WINDOWS: entry(WINDOWS)})

    def test_verify_restored_windows_lockfile_requires_real_pacman_and_id_parity(self):
        base = ci_msys2.build_base_entry("20261216", "1" * 64)
        rel_inv = "bash 5.2.037-2\nmingw-w64-ucrt-x86_64-gcc 15.1.0-1\n"
        ctrl_inv = "bash 5.2.037-2\nmingw-w64-ucrt-x86_64-grpc 1.71.0-1\n"

        def pkg(name, ver, repo):
            fn = f"{name}-{ver}-x86_64.pkg.tar.zst"
            url = ci_msys2.build_package_url(repo, fn)
            return dict(name=name, version=ver, repo=repo, filename=fn,
                        url=url, sig_url=url + ".sig", sha256="2" * 64)

        def prof_data(profile, inv, pkgs):
            ph = ci_msys2.sha(ci_msys2.encode(ci_msys2.normalize_packages(inv, profile, 2)))
            d = dict(packages_hash=ph, removed_base_packages=[], packages=pkgs)
            d["lock_hash"] = ci_msys2.compute_profile_lock_hash(profile, d, base["sha256"], 2)
            return d

        profiles = {
            "release": prof_data("release", rel_inv, [pkg("mingw-w64-ucrt-x86_64-gcc", "15.1.0-1", "ucrt64")]),
            "control": prof_data("control", ctrl_inv, [pkg("mingw-w64-ucrt-x86_64-grpc", "1.71.0-1", "ucrt64")]),
        }
        env_id = ci_msys2.compute_env_id({p: profiles[p]["lock_hash"] for p in ci_msys2.PROFILES}, 2)
        lock = ci_msys2.validate_lock(dict(
            schema=1, sequence=1, generation_id=f"lock-1-{env_id[:12]}",
            published_at="2026-12-30T00:00:00Z", source_sha=SHA, recipe_version=2,
            env_id=env_id, base=base, profiles=profiles,
        ))
        banner = b"g++.exe (Rev1) 15.1.0\n"
        compiler_hash = hashlib.sha256(banner).hexdigest()[:12]
        compat = dict(identity(WINDOWS, "lockfile"), compiler_hash=compiler_hash, msys2_env_id_or_pkg_hash=env_id)
        item = dict(entry(WINDOWS), compat=compat)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / oci.CHANNEL).write_text(json.dumps({WINDOWS: item}), encoding="utf-8")
            lock_path = root / "lock.json"
            lock_path.write_text(ci_msys2.encode(lock), encoding="utf-8")
            settings = dict(ci_msys2.read_config(), ci_source="lockfile")

            def fake_check_output(cmd, **kwargs):
                if cmd == ["g++.exe", "--version"]:
                    return banner
                if cmd == ["ccache", "--version"]:
                    return "ccache version 4.10\n"
                if cmd == ["pacman", "-Q"]:
                    return current_inv["text"]
                raise AssertionError(f"unexpected command: {cmd}")

            base_env = {"RUNNER_OS": "Windows", "RUNNER_ARCH": "X64"}

            # 1) Mismatched installed pacman -Q fails closed and never sets MSYS2_ID.
            current_inv = {"text": "bash 5.2.037-2\nmingw-w64-ucrt-x86_64-gcc 14.0.0-1\n"}
            with mock.patch.dict(os.environ, base_env, clear=True), \
                    mock.patch.object(ci_msys2, "read_config", return_value=settings), \
                    mock.patch.object(subprocess, "check_output", side_effect=fake_check_output), \
                    mock.patch.object(oci, "verify_archive"), mock.patch.object(oci, "probe"):
                with self.assertRaisesRegex(ValueError, "packages_hash"):
                    oci.verify_restored(root, {WINDOWS}, msys2_lockfile=lock_path)
                self.assertNotIn("MSYS2_ID", os.environ)
                self.assertNotIn("ADOPTED_ID", os.environ)

            # 2) Pre-set MSYS2_ID disagreeing with adopted lockfile fails closed.
            current_inv["text"] = rel_inv
            wrong_id = "f" * 16 if env_id != "f" * 16 else "e" * 16
            with mock.patch.dict(os.environ, {**base_env, "MSYS2_ID": wrong_id}, clear=True), \
                    mock.patch.object(ci_msys2, "read_config", return_value=settings), \
                    mock.patch.object(subprocess, "check_output", side_effect=fake_check_output), \
                    mock.patch.object(oci, "verify_archive"), mock.patch.object(oci, "probe"):
                with self.assertRaisesRegex(ValueError, "MSYS2_ID mismatch"):
                    oci.verify_restored(root, {WINDOWS}, msys2_lockfile=lock_path)
                self.assertEqual(os.environ["MSYS2_ID"], wrong_id)

            # 3) Matching pacman -Q + MSYS2_LOCKFILE env var succeeds and sets MSYS2_ID/ADOPTED_ID.
            with mock.patch.dict(os.environ, {**base_env, "MSYS2_LOCKFILE": str(lock_path)}, clear=True), \
                    mock.patch.object(ci_msys2, "read_config", return_value=settings), \
                    mock.patch.object(subprocess, "check_output", side_effect=fake_check_output), \
                    mock.patch.object(oci, "verify_archive") as va, mock.patch.object(oci, "probe") as pr:
                res = oci.verify_restored(root, {WINDOWS})
                self.assertEqual(res, {"verified": [WINDOWS]})
                self.assertEqual(os.environ["MSYS2_SOURCE"], "lockfile")
                self.assertEqual(os.environ["MSYS2_ID"], env_id)
                self.assertEqual(os.environ["ADOPTED_ID"], env_id)
                va.assert_called_once()
                pr.assert_called_once()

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

    def test_restore_failure_leaves_empty_cache(self):
        with tempfile.TemporaryDirectory() as tmp, chdir(tmp), redirect_stdout(io.StringIO()):
            dest = Path.cwd() / ".ccache"
            archive_path = Path("bad.zst")
            archive_path.touch()
            for status, item, corrupt in (
                ("missing", None, False), ("ok", entry(), False),
                ("unknown", None, False), ("corrupt", None, True),
                ("ok", entry(WINDOWS), True),
                ("unavailable", entry(WINDOWS), False),
            ):
                dest.mkdir(exist_ok=True)
                (dest / "partial").touch()
                result = oci.restore(archive_path, identity(WINDOWS), status, item, dest)
                self.assertEqual(result, dict(ccache_restore_corrupt=corrupt, snapshot_restored=False))
                self.assertEqual(list(dest.iterdir()), [])
            self.assertEqual(oci.restore(archive_path, identity(WINDOWS, "cache"), "missing", None, dest),
                             dict(ccache_restore_corrupt=False, snapshot_restored=False))

    def test_fetch_failures_are_not_bootstrap(self):
        registry = oci.Registry(CONFIG)
        def failure(message, *, status="404 Not Found", path=None):
            url = "https://ghcr.io/v2/rahanahu/vehicle-sil-ccache-ci/" + (path or "manifests/current")
            trace = (f'--> Request #2\n> Request URL: "{url}"\n> Request method: "HEAD"\n'
                     f'<-- Response #2\n< Response Status: "{status}"\nError response from registry: {message}\n')
            return subprocess.CalledProcessError(1, ["oras"], stderr=trace.encode())

        absent = failure(f"failed to resolve digest: {registry.repo}:current: not found")
        for message in ("HTTP 401", "HTTP 403", "denied: denied", "HTTP 429", "HTTP 500",
                        "failed to fetch token: not found", "manifest unknown: denied", "HTTP 503: NAME_UNKNOWN",
                        'GET "https://ghcr.io/token": response status code 404: Not Found'):
            with self.subTest(message=message), mock.patch.object(registry, "run", side_effect=[failure(message)]), \
                    self.assertRaises(subprocess.CalledProcessError):
                registry.resolve()
        for overrides in (dict(status="401 Unauthorized"), dict(status="403 Forbidden"),
                          dict(status="429 Too Many Requests"), dict(status="500 Internal Server Error"),
                          dict(path="token")):
            error = failure("name unknown: repository name not known to registry", **overrides)
            with self.subTest(**overrides), mock.patch.object(registry, "run", side_effect=[error]), \
                    self.assertRaises(subprocess.CalledProcessError):
                registry.resolve()
        for head in (absent, failure("manifest unknown: manifest unknown")):
            for tags in (["old"], []):
                with mock.patch.object(registry, "run", side_effect=[head]), \
                        mock.patch.object(registry, "list_tags", return_value=tags):
                    self.assertEqual(registry.resolve(), "")
        with mock.patch.object(registry, "run", side_effect=[absent]), \
                mock.patch.object(registry, "list_tags", return_value=["current"]), \
                self.assertRaises(ValueError):
            registry.resolve()
        for error in (failure("HTTP 503"), subprocess.TimeoutExpired("oras", 2),
                      oci.RegistryTransportError("registry HTTP 503", retryable=True)):
            with mock.patch.object(registry, "run", side_effect=error), mock.patch.object(oci.time, "sleep"):
                self.assertEqual(
                    oci.resolve_channel(registry),
                    dict(channel_json={}, channel_status="unavailable", channel_run_number=0),
                )
        with mock.patch.object(registry, "run", side_effect=[absent]), \
                mock.patch.object(registry, "list_tags", side_effect=ValueError("registry returned errors in HTTP 200 tag list")):
            self.assertEqual(
                oci.resolve_channel(registry),
                dict(channel_json={}, channel_status="corrupt", channel_run_number=0),
            )

    def test_fetch_only_scheduled_archives(self):
        env = dict(DOCS_ONLY="false", PRESETS="[]", TSAN="false", FULL="false", WINDOWS="true",
                   WINDOWS_CONTROL="false", CTEST_FILTER="scripts")
        self.assertEqual(oci.scheduled_presets(env), set())
        env.update(PRESETS=json.dumps([LINUX]), TSAN="true")
        expected = {LINUX, WINDOWS, "linux-clang-tsan"}
        self.assertEqual(oci.scheduled_presets(env), expected)
        self.assertEqual(oci.scheduled_presets(dict(env, DOCS_ONLY="true")), set())
        self.assertEqual(oci.scheduled_presets(dict(env, FULL="true", WINDOWS_CONTROL="true")),
                         expected | {"linux-oldest-cmake", "windows-mingw-control"})
        with self.assertRaises(ValueError):
            oci.scheduled_presets(dict(env, PRESETS='["../other"]'))
        registry = mock.Mock()
        registry.channel.return_value = {"source_run_number": 1, "presets": {p: entry(p) for p in policy.PRESET_SPECS}}
        bad_preset = sorted(expected)[1]

        def snapshot_side_effect(preset, *args, **kwargs):
            if preset == bad_preset:
                raise ValueError("bad digest")

        registry.snapshot.side_effect = snapshot_side_effect
        result = oci.fetch_snapshots(registry, expected, Path("fixture"))
        self.assertEqual({call.args[0] for call in registry.snapshot.call_args_list}, expected)
        self.assertTrue(all(call.kwargs.get("verify_zstd") is True for call in registry.snapshot.call_args_list))
        self.assertEqual(result["rejected"], [bad_preset])
        self.assertEqual(result["ready"], [p for p in sorted(expected) if p != bad_preset])
        with tempfile.TemporaryDirectory() as tmp:
            registry.snapshot.reset_mock(side_effect=True)
            registry.snapshot.return_value = None
            oci.fetch_snapshots(registry, {WINDOWS}, Path(tmp), verify=True)
            registry.snapshot.assert_called_once()
            self.assertIs(registry.snapshot.call_args.kwargs.get("verify_zstd"), False)

    def test_fetch_snapshots_parallel_deterministic_and_preset_filter(self):
        all_entries = {p: entry(p) for p in policy.PRESET_SPECS}
        registry = mock.Mock()
        registry.resolve.return_value = D1
        registry.channel.return_value = {"source_run_number": 1, "presets": all_entries}

        # 1. Prove concurrent execution across >=2 workers + deterministic sorted ready/rejected/warning order
        # even when later-sorted presets complete or fail before earlier-sorted presets.
        targets = {"windows-mingw-release", "linux-gcc-debug", "linux-clang-tsan", "linux-gcc-control"}
        ordered = sorted(targets)  # [linux-clang-tsan, linux-gcc-control, linux-gcc-debug, windows-mingw-release]
        barrier = threading.Barrier(2, timeout=5)
        later_done = threading.Event()
        seen_relays = {}
        lock = threading.Lock()

        def concurrent_snapshot(preset, item, *, relay=None, verify_zstd=True):
            with lock:
                seen_relays[preset] = (relay, verify_zstd)
            if preset in (ordered[0], ordered[3]):
                barrier.wait()
            if preset == ordered[3]:
                later_done.set()
                raise ValueError("later corrupt")
            if preset == ordered[0]:
                self.assertTrue(later_done.wait(timeout=5), "later preset should finish first")
                raise ValueError("earlier corrupt")
            if preset == ordered[1]:
                self.assertTrue(later_done.wait(timeout=5), "later preset should finish first")

        registry.snapshot.side_effect = concurrent_snapshot
        buf = io.StringIO()
        with tempfile.TemporaryDirectory() as tmp, redirect_stdout(buf):
            root = Path(tmp)
            result = oci.fetch_snapshots(registry, targets, root)
        self.assertEqual(result["ready"], [ordered[1], ordered[2]])
        self.assertEqual(result["rejected"], [ordered[0], ordered[3]])
        warnings = [line for line in buf.getvalue().splitlines() if line.startswith("::warning::Cannot relay ")]
        self.assertEqual(
            warnings,
            [f"::warning::Cannot relay {ordered[0]}, building cold",
             f"::warning::Cannot relay {ordered[3]}, building cold"],
        )
        for preset in ordered:
            self.assertEqual(seen_relays[preset], (root / preset, True))

        # 2. verify=True runs in parallel with verify_zstd=False and propagates the earliest-sorted failure.
        verify_targets = {p for p, (_, win) in policy.PRESET_SPECS.items() if not win}
        verify_ordered = sorted(verify_targets)
        v_barrier = threading.Barrier(2, timeout=5)
        v_later_failed = threading.Event()

        def verify_fail_snapshot(preset, item, *, relay=None, verify_zstd=True):
            self.assertIs(verify_zstd, False)
            if preset in (verify_ordered[0], verify_ordered[-1]):
                v_barrier.wait()
            if preset == verify_ordered[-1]:
                v_later_failed.set()
                raise ValueError(f"failed:{preset}")
            if preset == verify_ordered[0]:
                self.assertTrue(v_later_failed.wait(timeout=5))
                raise ValueError(f"failed:{preset}")

        registry.snapshot.side_effect = verify_fail_snapshot
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with self.assertRaisesRegex(ValueError, f"^failed:{verify_ordered[0]}$"):
                oci.fetch_snapshots(registry, verify_targets, root, verify=True)
            self.assertFalse((root / oci.CHANNEL).exists())

        # verify=True parallel success writes channel.json once all 7 Linux snapshots finish.
        s_barrier = threading.Barrier(2, timeout=5)

        def verify_ok_snapshot(preset, item, *, relay=None, verify_zstd=True):
            self.assertIs(verify_zstd, False)
            if preset in (verify_ordered[0], verify_ordered[1]):
                s_barrier.wait()

        registry.snapshot.side_effect = verify_ok_snapshot
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            res = oci.fetch_snapshots(registry, verify_targets, root, verify=True)
            self.assertEqual(res["ready"], verify_ordered)
            self.assertEqual(res["rejected"], [])
            self.assertEqual(oci.load(root / oci.CHANNEL), all_entries)

        # 3. Sequential path preserved when len(targets) <= 1 (no ThreadPoolExecutor created).
        registry.snapshot.side_effect = None
        registry.snapshot.return_value = None
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(oci.concurrent.futures, "ThreadPoolExecutor") as pool_cls:
            res = oci.fetch_snapshots(registry, {LINUX}, Path(tmp))
            self.assertEqual(res["ready"], [LINUX])
            pool_cls.assert_not_called()

        # 4. Preset subset filter (--presets / FETCH_PRESETS) intersects with scheduled_presets.
        self.assertIsNone(oci.parse_preset_filter(None))
        self.assertIsNone(oci.parse_preset_filter(""))
        self.assertIsNone(oci.parse_preset_filter("   "))
        self.assertEqual(oci.parse_preset_filter("[]"), set())
        self.assertEqual(
            oci.parse_preset_filter('["windows-mingw-release", "windows-mingw-control"]'),
            {"windows-mingw-release", "windows-mingw-control"},
        )
        self.assertEqual(
            oci.parse_preset_filter("linux-clang-tsan, linux-oldest-cmake"),
            {"linux-clang-tsan", "linux-oldest-cmake"},
        )
        for bad_raw in ("unknown-preset", '["../other"]', '{"a":1}', "linux-gcc-debug,", ",linux-gcc-debug", "[123]"):
            with self.subTest(bad_filter=bad_raw), self.assertRaises(ValueError):
                oci.parse_preset_filter(bad_raw)

        base_env = dict(
            DOCS_ONLY="false",
            PRESETS=json.dumps([LINUX, "linux-gcc-control"]),
            TSAN="true",
            FULL="false",
            WINDOWS="true",
            WINDOWS_CONTROL="false",
            CTEST_FILTER="",
        )
        with tempfile.TemporaryDirectory() as tmp:
            for label, cli_args, env_extra, expected_presets in (
                ("omitted", ["fetch"], {}, {LINUX, "linux-gcc-control", "linux-clang-tsan", WINDOWS}),
                ("env-json", ["fetch"], {"FETCH_PRESETS": json.dumps([WINDOWS, "windows-mingw-control"])}, {WINDOWS}),
                ("env-csv", ["fetch"], {"FETCH_PRESETS": "linux-clang-tsan,linux-oldest-cmake"}, {"linux-clang-tsan"}),
                ("cli-overrides-env", ["fetch", "--presets", f"{LINUX},linux-gcc-release"],
                 {"FETCH_PRESETS": json.dumps([WINDOWS])}, {LINUX}),
                ("empty-json-list", ["fetch"], {"FETCH_PRESETS": "[]"}, set()),
            ):
                with self.subTest(filter_case=label):
                    sub_root = Path(tmp) / label
                    sub_root.mkdir()
                    with mock.patch.dict(os.environ, {**base_env, "RUNNER_TEMP": str(sub_root), **env_extra}, clear=False), \
                            mock.patch.object(oci, "fetch_snapshots", return_value={"ready": []}) as fake_fetch:
                        if "FETCH_PRESETS" not in env_extra:
                            os.environ.pop("FETCH_PRESETS", None)
                        oci.execute(oci.parser().parse_args(cli_args))
                        self.assertEqual(fake_fetch.call_args.args[1], expected_presets)

    def test_anonymous_layout_keeps_local_transport(self):
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(subprocess, "run") as run:
            layout = Path(tmp).resolve() / "layout"
            registry = oci.Registry(CONFIG, layout=layout, anonymous=True)
            registry.run("resolve", registry.tagged("current"))
            self.assertEqual(run.call_args.kwargs["cwd"], layout.parent)
            self.assertEqual(run.call_args.args[0][:-1],
                             ["oras", "resolve", "layout:current", "--oci-layout", "--registry-config"])

    def test_verify_restored_windows_uses_gpp_exe_banner_and_reports_mismatch(self):
        settings = dict(ci_msys2.read_config(), ci_source="cache")
        outputs = ci_msys2.config_outputs(settings)
        win_presets = ("windows-mingw-control", WINDOWS)
        expected_hash = "72b58b847b35"
        mismatched_hash = "73eff5a7e786"
        entries = {}
        for preset in win_presets:
            profile = preset.removeprefix("windows-mingw-")
            compat = dict(identity(preset, "cache"), compiler_hash=expected_hash,
                          msys2_env_id_or_pkg_hash=outputs[profile + "_pkg_hash"])
            entries[preset] = dict(entry(preset), compat=compat)

        calls = []

        def fake_check_output(cmd, **kwargs):
            calls.append(cmd)
            if cmd == ["ccache", "--version"]:
                return "ccache version 4.10.2\n"
            if cmd == ["g++.exe", "--version"]:
                return b"g++.exe (Rev9, Built by MSYS2 project) 16.2.0\r\nCopyright\r\n"
            if cmd == ["g++", "--version"]:
                return b"g++ (Rev9, Built by MSYS2 project) 16.2.0\r\nCopyright\r\n"
            raise AssertionError(f"unexpected command: {cmd}")

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / oci.CHANNEL).write_text(json.dumps(entries), encoding="utf-8")
            with mock.patch.dict(os.environ, RUNNER_OS="Windows", RUNNER_ARCH="X64"), \
                    mock.patch.object(ci_msys2, "read_config", return_value=settings), \
                    mock.patch.object(subprocess, "check_output", side_effect=fake_check_output), \
                    mock.patch.object(oci, "verify_archive") as verify_archive, \
                    mock.patch.object(oci, "probe") as probe:
                self.assertEqual(oci.verify_restored(root, set(win_presets)),
                                 {"verified": list(win_presets)})
                self.assertEqual([cmd for cmd in calls if cmd[0] != "ccache"],
                                 [["g++.exe", "--version"], ["g++.exe", "--version"]])
                self.assertEqual(verify_archive.call_count, 2)
                self.assertEqual(probe.call_count, 2)

            calls.clear()
            mismatched = dict(entries["windows-mingw-control"],
                              compat=dict(entries["windows-mingw-control"]["compat"],
                                          compiler_hash=mismatched_hash))
            (root / oci.CHANNEL).write_text(json.dumps({"windows-mingw-control": mismatched}), encoding="utf-8")
            with mock.patch.dict(os.environ, RUNNER_OS="Windows", RUNNER_ARCH="X64"), \
                    mock.patch.object(ci_msys2, "read_config", return_value=settings), \
                    mock.patch.object(subprocess, "check_output", side_effect=fake_check_output), \
                    mock.patch.object(oci, "verify_archive") as verify_archive, \
                    mock.patch.object(oci, "probe") as probe:
                with self.assertRaises(ValueError) as ctx:
                    oci.verify_restored(root, {"windows-mingw-control"})
                message = str(ctx.exception)
                self.assertIn("incompatible verification toolchain for windows-mingw-control", message)
                self.assertIn(f"expected={mismatched['compat']}", message)
                self.assertIn(f"actual={entries['windows-mingw-control']['compat']}", message)
                verify_archive.assert_not_called()
                probe.assert_not_called()


@unittest.skipUnless(shutil.which("zstd"), "requires zstd")
class Archives(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.cache = self.root / ".ccache"
        self.path = self.root / oci.ARCHIVE
        self.dest = self.root / "restored"
        (self.cache / NAME).parent.mkdir(parents=True)
        (self.cache / NAME).write_bytes(b"\xcc\xac" + b"a" * 298)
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

    def test_relay_sanitizes_and_rechecks_before_restore(self):
        with chdir(self.root):
            (self.cache / "0/stats").write_bytes(b"stats")
            (self.cache / "ccache.conf").write_bytes(b"private")
            (self.cache / "0/token").write_bytes(b"private")
            info = archive.pack_archive(self.cache, self.path, self.cap, objects_only=True)
            details = archive.verify_archive(self.path, info["archive_sha256"], self.cap, objects_only=True)
            self.assertEqual(details["objects"], 1)
            self.assertGreater(details["expanded_bytes"], 300)
            before_restore = time.time()
            result = oci.restore(self.path, identity(), "ok", dict(entry(), **info), self.cache)
            self.assertEqual(result, dict(ccache_restore_corrupt=False, snapshot_restored=True))
            self.assertEqual([p for p in self.cache.rglob("*") if p.is_file()], [self.cache / NAME])
            restored_mtime = (self.cache / NAME).stat().st_mtime
            self.assertLessEqual(restored_mtime, before_restore - oci.RESTORE_BACKDATE_SECONDS + 5)
            for bad_backdate in (-1, True, "60"):
                with self.assertRaisesRegex(ValueError, "invalid backdate_seconds"):
                    archive.verify_archive(self.path, info["archive_sha256"], self.cap,
                                           objects_only=True, backdate_seconds=bad_backdate)
            (self.cache / NAME).write_bytes(b"arbitrary data with a cache filename")
            with self.assertRaisesRegex(ValueError, "only ccache objects"):
                archive.pack_archive(self.cache, self.root / "invalid.zst", self.cap, objects_only=True)
            self.path.write_bytes(b"X" * info["size_bytes"])
            result = oci.restore(self.path, identity(), "ok", dict(entry(), **info), self.cache)
            self.assertEqual(result, dict(ccache_restore_corrupt=True, snapshot_restored=False))
            self.assertEqual(list(self.cache.iterdir()), [])

    @unittest.skipUnless(all(shutil.which(t) for t in ("gcc", "g++", "ccache")), "requires GCC and ccache")
    def test_restored_backdated_cache_prunes_stale_entries_and_keeps_hits(self):
        import ci_cache_policy as policy

        with chdir(self.root):
            src_dir = self.root / "src"
            src_dir.mkdir()
            settings = self.root / "empty.conf"
            settings.touch()
            build_env = {k: v for k, v in os.environ.items() if not k.startswith("CCACHE_")}
            build_env.update(
                CCACHE_DIR=str(self.cache),
                CCACHE_CONFIGPATH=str(settings),
                CCACHE_TEMPDIR=str(self.root / "tmp"),
                CCACHE_MAXSIZE="0",
            )
            (src_dir / "keep.c").write_text("int keep(void) { return 1; }\n", encoding="utf-8")
            (src_dir / "stale.c").write_text("int stale(void) { return 2; }\n", encoding="utf-8")
            for src in ("keep.c", "stale.c"):
                subprocess.run(["ccache", "gcc", "-c", src], cwd=src_dir, env=build_env, check=True)
            info = archive.pack_archive(self.cache, self.path, self.cap, objects_only=True)

            result = oci.restore(self.path, identity(), "ok", dict(entry(), **info), self.cache)
            self.assertEqual(result, dict(ccache_restore_corrupt=False, snapshot_restored=True))
            before_objs = sorted(p for p in self.cache.rglob("*") if p.is_file() and archive.is_object(p.relative_to(self.cache).as_posix()))
            self.assertGreaterEqual(len(before_objs), 2)

            # Build only keep.c (hits restored cache -> refreshes mtime) and edit stale.c (new miss).
            subprocess.run(["ccache", "-z"], env=build_env, check=True, capture_output=True)
            build_start = int(time.time())
            (src_dir / "stale.c").write_text("int stale(void) { return 99; }\n", encoding="utf-8")
            for src in ("keep.c", "stale.c"):
                subprocess.run(["ccache", "gcc", "-c", src], cwd=src_dir, env=build_env, check=True)
            st1 = policy.read_ccache_stats(env=build_env)
            self.assertIsNotNone(st1)
            self.assertEqual((st1.direct_hits, st1.misses), (1, 1))

            evict_age = policy.compute_evict_age(build_start_epoch=build_start, now_epoch=int(time.time()))
            effective_age = policy.run_ccache_prune(ccache_bin="ccache", evict_age=evict_age, env=build_env)
            if effective_age != "unsupported":
                after_objs = sorted(p for p in self.cache.rglob("*") if p.is_file() and archive.is_object(p.relative_to(self.cache).as_posix()))
                # Old stale.c entry was evicted; active keep.c + new stale.c remain and hit 2/2.
                self.assertLess(len(after_objs), len(before_objs) + 2)
                subprocess.run(["ccache", "-z"], env=build_env, check=True, capture_output=True)
                for src in ("keep.c", "stale.c"):
                    subprocess.run(["ccache", "gcc", "-c", src], cwd=src_dir, env=build_env, check=True)
                st2 = policy.read_ccache_stats(env=build_env)
                self.assertEqual((st2.direct_hits, st2.misses), (2, 0))

    @unittest.skipUnless(all(shutil.which(t) for t in ("gcc", "g++", "ccache")), "requires GCC and ccache")
    def test_verify_restore_requires_first_compile_hits(self):
        with self.assertRaisesRegex(ValueError, "restored direct hits"):
            oci.probe(self.cache, LINUX, 1234, verify=True)
        oci.probe(self.cache, LINUX, 2468, verify=False)
        relay = self.root / LINUX
        relay.mkdir()
        data = archive.pack_archive(self.cache, relay / oci.ARCHIVE, self.cap, objects_only=True)
        with mock.patch.dict(os.environ, RUNNER_OS="Linux", RUNNER_ARCH="X64"):
            compiler = subprocess.check_output(["g++", "--version"]).splitlines()[0] + bytes([10])
            os.environ.update(CCACHE_PRESET=LINUX, COMPILER_HASH=hashlib.sha256(compiler).hexdigest()[:12])
            item = dict(entry(), compat=oci.runner_identity(), source_run_id=2468, **data)
            (self.root / oci.CHANNEL).write_text(json.dumps({LINUX: item}))
            self.assertEqual(oci.verify_restored(self.root, {LINUX}), {"verified": [LINUX]})
            # Pre-warm the edited probe unit so the second compile gets 2/2 hits instead of 1 hit + 1 miss.
            oci.probe(self.cache, LINUX, 2468, verify=True)
            (relay / oci.ARCHIVE).unlink()
            prewarmed = archive.pack_archive(self.cache, relay / oci.ARCHIVE, self.cap, objects_only=True)
            (self.root / oci.CHANNEL).write_text(json.dumps({LINUX: dict(item, **prewarmed)}))
            with self.assertRaisesRegex(ValueError, "expected exactly one edited miss"):
                oci.verify_restored(self.root, {LINUX})
            (relay / oci.ARCHIVE).unlink()
            with self.assertRaises(FileNotFoundError):
                oci.verify_restored(self.root, {LINUX})

    def test_validate_local(self):
        result = oci.validate_local()
        self.assertTrue(result["verified"])
        if all(shutil.which(tool) for tool in ("ccache", "gcc", "g++")):
            self.assertTrue(result["compiler_tested"])

    @unittest.skipUnless(shutil.which("ccache"), "requires ccache")
    def test_candidate_cli_and_metadata(self):
        config = self.root / "config.json"
        config.write_text(json.dumps(dict(CONFIG, ccache_source="cache", publish_enabled=True)))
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
        self.assertTrue(run("decide-upload", CHANNEL_STATUS="unavailable")["should_upload"])
        config.write_text(json.dumps(dict(CONFIG, ccache_source="ghcr", publish_enabled=True)))
        for status in ("unknown", "unavailable", "corrupt"):
            self.assertFalse(run("decide-upload", CHANNEL_STATUS=status, MISSES="100")["should_upload"])
        config.write_text(json.dumps(dict(CONFIG, publish_enabled=True)))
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
            if policy.PRESET_SPECS[preset][1]:
                profile = preset.removeprefix("windows-mingw-")
                package_hash = ci_msys2.config_outputs(ci_msys2.read_config())[profile + "_pkg_hash"]
                meta["compat"] = dict(identity(preset, "cache"), msys2_env_id_or_pkg_hash=package_hash)
            del meta["digest"], meta["published_at"]
            return meta

        def publish(number, preset=None, target=None, guard=lambda: None):
            root = self.root / str(number)
            root.mkdir()
            plan = dict(number=number, epoch=1, artifacts={preset: 123}, action="publish-from-run")
            if number == 1:
                plan.update(action="bootstrap", artifacts={p: i for i, p in enumerate(policy.PRESET_SPECS, 1)})
            if target:
                plan.update(action="rollback", target=target)
            settings = dict(ci_msys2.read_config(), ci_source="cache")
            with mock.patch.object(ci_msys2, "read_config", return_value=settings), \
                    mock.patch.dict(os.environ, GITHUB_RUN_ID=str(number), GITHUB_RUN_ATTEMPT="1",
                                 GITHUB_STEP_SUMMARY=""), mock.patch.object(writer, "download", side_effect=download):
                writer.publish(registry, dict(CONFIG, ccache_source="cache" if number == 1 else "ghcr"),
                               plan, root, guard)
            return registry.resolve()

        first = publish(1, LINUX)
        second = publish(2, WINDOWS)
        self.assertEqual(set(registry.channel(second)["presets"]), set(policy.PRESET_SPECS))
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
        sha2 = "b" * 40
        with mock.patch.dict(os.environ, GITHUB_REPOSITORY=oci.REPO, GITHUB_REF=oci.MAIN), \
                mock.patch.object(writer, "git") as git, \
                mock.patch.object(writer, "repo_api") as repo_api:
            remote = f"{SHA}\t{oci.MAIN}"
            git.side_effect = [SHA, SHA, remote]
            self.assertEqual(writer.live_config(), (SHA, CONFIG))
            self.assertEqual(git.call_args_list, [mock.call("rev-parse", "HEAD"),
                             mock.call("rev-parse", "origin/main"), mock.call("ls-remote", "origin", oci.MAIN)])
            repo_api.assert_not_called()

            for env, origin, live in (({"GITHUB_REPOSITORY": "fork/repo"}, SHA, remote),
                                      ({"GITHUB_REF": "refs/heads/other"}, SHA, remote),
                                      ({}, sha2, remote)):
                with self.subTest(env=env, origin=origin, live=live), mock.patch.dict(os.environ, env), \
                        self.assertRaises(ValueError):
                    git.side_effect = [SHA, origin, live]
                    writer.live_config()

            # Unrelated forward main commit with identical .github/ccache-ci.json succeeds.
            def forward_api(endpoint, *, accept=None):
                if endpoint == f"compare/{SHA}...{sha2}":
                    return {"status": "ahead", "ahead_by": 1, "behind_by": 0}
                if endpoint == f"contents/.github/ccache-ci.json?ref={sha2}" and accept == "application/vnd.github.raw+json":
                    return json.dumps(CONFIG).encode("utf-8")
                self.fail(f"unexpected repo_api: {endpoint} accept={accept}")

            repo_api.side_effect = forward_api
            git.side_effect = [SHA, SHA, f"{sha2}\t{oci.MAIN}"]
            self.assertEqual(writer.live_config(), (sha2, CONFIG))

            # Diverged or behind remote tip aborts immediately without trusting remote config.
            for status_payload in ({"status": "diverged", "behind_by": 1},
                                   {"status": "behind", "behind_by": 1},
                                   {"status": "ahead", "behind_by": 1}):
                with self.subTest(compare=status_payload), self.assertRaises(ValueError):
                    repo_api.side_effect = [status_payload]
                    git.side_effect = [SHA, SHA, f"{sha2}\t{oci.MAIN}"]
                    writer.live_config()

            # Changed .github/ccache-ci.json at live_tip aborts immediately (kill-switch / epoch / source).
            for key, value in (("publish_enabled", False), ("publish_epoch", 2),
                               ("ccache_source", "cache"), ("retention_count", 4)):
                with self.subTest(changed_config=key), self.assertRaisesRegex(ValueError, "live ccache configuration changed"):
                    repo_api.side_effect = [
                        {"status": "ahead", "behind_by": 0},
                        json.dumps({**CONFIG, key: value}).encode("utf-8"),
                    ]
                    git.side_effect = [SHA, SHA, f"{sha2}\t{oci.MAIN}"]
                    writer.live_config()

            # Compare API or Contents API errors fail closed.
            with self.subTest(api_error="compare"), self.assertRaises(subprocess.CalledProcessError):
                repo_api.side_effect = subprocess.CalledProcessError(1, ["gh", "api"])
                git.side_effect = [SHA, SHA, f"{sha2}\t{oci.MAIN}"]
                writer.live_config()
            with self.subTest(api_error="contents"), self.assertRaises(subprocess.CalledProcessError):
                repo_api.side_effect = [
                    {"status": "ahead", "behind_by": 0},
                    subprocess.CalledProcessError(1, ["gh", "api"]),
                ]
                git.side_effect = [SHA, SHA, f"{sha2}\t{oci.MAIN}"]
                writer.live_config()

            git.side_effect = [SHA, SHA, subprocess.CalledProcessError(1, ["git", "ls-remote"])]
            with self.assertRaises(subprocess.CalledProcessError):
                writer.live_config()

    def test_main_rechecks_preflight_before_and_during_publication(self):
        sha2 = "b" * 40
        sha3 = "c" * 40
        plan = dict(head=SHA, epoch=1, artifacts={LINUX: 35}, config=CONFIG)
        forward_plan = dict(plan, head=sha2)
        changed = dict(plan, artifacts={LINUX: 36})
        with mock.patch.object(sys, "argv", ["publisher", "publish"]), \
                mock.patch.dict(os.environ, PUBLISH_PLAN=json.dumps(plan)), \
                mock.patch.object(writer, "preflight") as check, mock.patch.object(writer, "publish") as publish, \
                mock.patch.object(writer, "repo_api") as repo_api:
            for result in ({}, changed):
                with self.subTest(result=result), self.assertRaisesRegex(ValueError, "changed"):
                    check.return_value = result
                    writer.main()
                publish.assert_not_called()
            check.reset_mock()
            check.side_effect = [plan, forward_plan, changed]
            repo_api.side_effect = [
                {"status": "ahead", "behind_by": 0},      # guard(): SHA -> sha2
                {"status": "ahead", "behind_by": 0},      # check_tip(): sha2 -> sha3
                {"status": "diverged", "behind_by": 1},   # check_tip(): sha3 -> SHA (rejected)
            ]
            with mock.patch.object(writer, "live_config",
                                   side_effect=[(sha2, CONFIG), (sha3, CONFIG), (SHA, CONFIG), (sha3, dict(CONFIG, publish_enabled=False))]) as live:
                writer.main()
                publish.assert_called_once()
                self.assertEqual(check.call_count, 1)
                guard = publish.call_args.args[-1]
                check_tip = publish.call_args.kwargs["check_tip"]
                guard()
                with self.assertRaisesRegex(ValueError, "changed"):
                    guard()
                self.assertEqual(check.call_count, 3)
                check_tip()
                check_tip()
                with self.assertRaisesRegex(ValueError, "main tip or configuration changed"):
                    check_tip()
                with self.assertRaisesRegex(ValueError, "main tip or configuration changed"):
                    check_tip()
                self.assertEqual(live.call_count, 4)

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
        plan = dict(number=11, epoch=1, artifacts={LINUX: 35}, action="publish-from-run")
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
                self.assertEqual(args, ("tag", f"{registry.repo}@{staged}", "current"))
                calls.append("switch")

            def list_tags():
                calls.append("tags")
                return list(tags)

            registry.run = run
            registry.list_tags = list_tags

            def attempt(base=D1, live=D1, fail_at=0, fail_tip=False):
                calls.clear()
                registry.resolve = mock.Mock(side_effect=[base, live])
                download.return_value = entry(number=11)

                def guard():
                    calls.append("guard")
                    if calls.count("guard") == fail_at:
                        raise ValueError("stale main")

                def check_tip():
                    calls.append("tip")
                    if fail_tip:
                        raise ValueError("main tip moved")

                settings = dict(CONFIG, ccache_source="cache" if plan["action"] == "bootstrap" else "ghcr")
                writer.publish(registry, settings, plan, root, guard, check_tip=check_tip)

            tags = [tag]
            expected = ["guard", "snapshot", "guard", "channel", "guard"]
            for n in (1, 2, 3):
                with self.subTest(guard=n), self.assertRaisesRegex(ValueError, "stale main"):
                    attempt(fail_at=n)
                self.assertEqual(calls, expected[:2 * n - 1])
            with self.assertRaisesRegex(ValueError, "live channel changed"):
                attempt(D1, D2)
            self.assertEqual(calls, expected)
            with self.subTest(guard=4), self.assertRaisesRegex(ValueError, "stale main"):
                attempt(D1, D1, fail_at=4)
            self.assertEqual(calls, [*expected, "guard"])
            with self.assertRaisesRegex(ValueError, "main tip moved"):
                attempt(D1, D1, fail_tip=True)
            self.assertEqual(calls, [*expected, "guard", "tip"])
            attempt(D1, D1)
            self.assertEqual(calls, [*expected, "guard", "tip", "switch"])
            with self.assertRaisesRegex(ValueError, "existing channel"):
                attempt("", "")
            self.assertEqual(calls, [])
            plan["action"] = "bootstrap"
            with self.assertRaisesRegex(ValueError, "nine distinct"):
                attempt("", "")
            self.assertEqual(calls, [])
            plan["artifacts"] = {p: i for i, p in enumerate(policy.PRESET_SPECS, 1)}
            download.reset_mock()
            with mock.patch.object(writer, "require_adopted_windows"), self.assertRaisesRegex(ValueError, "absent current"):
                attempt()
            download.assert_not_called()
            self.assertEqual(calls, [])
            with mock.patch.object(registry, "resolve", side_effect=subprocess.TimeoutExpired("oras", 1)), \
                    self.assertRaises(subprocess.TimeoutExpired):
                writer.publish(registry, BOOTSTRAP_CONFIG, plan, root, mock.Mock())
            self.assertEqual(calls, [])
            download.side_effect = lambda directory, p, *args: entry(p, 11)
            expected = ["guard"] + ["snapshot"] * 9 + ["guard", "channel", "guard", "tags"]
            with mock.patch.object(writer, "require_adopted_windows"):
                for tags in ([], ["other"], [tag, "current"]):
                    with self.subTest(tags=tags), self.assertRaisesRegex(ValueError, "bootstrap"):
                        attempt("", "")
                    self.assertEqual(calls, expected)
                tags = [tag]
                with self.subTest(guard=4), self.assertRaisesRegex(ValueError, "stale main"):
                    attempt("", "", fail_at=4)
                self.assertEqual(calls, [*expected, "guard"])
                with self.assertRaisesRegex(ValueError, "main tip moved"):
                    attempt("", "", fail_tip=True)
                self.assertEqual(calls, [*expected, "guard", "tip"])
                attempt("", "")
                self.assertEqual(calls, [*expected, "guard", "tip", "switch"])
                self.assertEqual(oci.load(root / oci.CHANNEL)["sequence"], 1)

    def test_parallel_staging_determinism_and_partial_failure_safety(self):
        first = oci.build_channel_manifest(CONFIG, None, "", {p: entry(p) for p in policy.PRESET_SPECS})
        staged_channel = "sha256:" + "9" * 64
        batch_presets = ["windows-mingw-release", "linux-gcc-debug", "linux-clang-tsan"]
        ordered = sorted(batch_presets)
        plan = dict(
            head=SHA,
            number=12,
            epoch=1,
            artifacts={p: idx for idx, p in enumerate(batch_presets, 1)},
            action="publish-from-run",
        )
        digests = {p: f"sha256:{str(idx) * 64}" for idx, p in enumerate(ordered, 3)}

        # 1. Prove >=2 presets stage concurrently and channel manifest preserves deterministic order
        # even when a later-sorted preset completes before an earlier-sorted preset.
        barrier = threading.Barrier(2, timeout=5)
        later_done = threading.Event()
        tag_calls = []

        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(
                os.environ, GITHUB_RUN_ID="301", GITHUB_RUN_ATTEMPT="1", GITHUB_STEP_SUMMARY=""), \
                mock.patch.object(writer, "summary"), \
                mock.patch.object(writer, "require_adopted_windows"), \
                mock.patch.object(writer, "download", side_effect=lambda directory, p, *args: entry(p, 12)):
            root = Path(tmp)
            registry = oci.Registry(CONFIG)
            registry.resolve = mock.Mock(side_effect=[D1, D1])
            registry.snapshot = mock.Mock()
            registry.channel = lambda digest: oci.load(root / oci.CHANNEL) if digest == staged_channel else first

            def parallel_run(*args, **kwargs):
                if args[0] == "push":
                    ref = args[1]
                    if ref.endswith("-channel"):
                        return json.dumps({"digest": staged_channel}).encode()
                    preset = ref.split("stage-301-1-", 1)[1]
                    if preset in (ordered[0], ordered[2]):
                        barrier.wait()
                    if preset == ordered[2]:
                        later_done.set()
                    elif preset == ordered[0]:
                        self.assertTrue(later_done.wait(timeout=5))
                    return json.dumps({"digest": digests[preset]}).encode()
                if args[0] == "tag":
                    tag_calls.append(args)
                    return b""
                self.fail(f"unexpected oras command: {args!r}")

            registry.run = parallel_run
            writer.publish(registry, CONFIG, plan, root, lambda: None, check_tip=lambda: None)
            self.assertEqual(len(tag_calls), 1)
            published = oci.load(root / oci.CHANNEL)
            for preset in ordered:
                self.assertEqual(published["presets"][preset]["digest"], digests[preset])
            self.assertEqual(list(published["presets"]), sorted(published["presets"]))

        # 2. Partial worker failure during parallel staging performs ZERO channel pushes and ZERO tag switches.
        fail_barrier = threading.Barrier(2, timeout=5)
        channel_pushed = []
        tag_calls.clear()

        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(
                os.environ, GITHUB_RUN_ID="302", GITHUB_RUN_ATTEMPT="1", GITHUB_STEP_SUMMARY=""), \
                mock.patch.object(writer, "summary"), \
                mock.patch.object(writer, "require_adopted_windows"), \
                mock.patch.object(writer, "download", side_effect=lambda directory, p, *args: entry(p, 12)):
            root = Path(tmp)
            registry = oci.Registry(CONFIG)
            registry.resolve = mock.Mock(return_value=D1)
            registry.snapshot = mock.Mock()
            registry.channel = mock.Mock(return_value=first)

            def failing_run(*args, **kwargs):
                if args[0] == "push":
                    ref = args[1]
                    if ref.endswith("-channel"):
                        channel_pushed.append(ref)
                        return json.dumps({"digest": staged_channel}).encode()
                    preset = ref.split("stage-302-1-", 1)[1]
                    if preset in (ordered[0], ordered[1]):
                        fail_barrier.wait()
                    if preset == ordered[1]:
                        raise subprocess.CalledProcessError(1, ["oras", "push"], stderr=b"push failed")
                    return json.dumps({"digest": digests[preset]}).encode()
                if args[0] == "tag":
                    tag_calls.append(args)
                    return b""
                self.fail(f"unexpected oras command: {args!r}")

            registry.run = failing_run
            with self.assertRaises(subprocess.CalledProcessError):
                writer.publish(registry, CONFIG, plan, root, lambda: None, check_tip=lambda: None)
            self.assertEqual(channel_pushed, [])
            self.assertEqual(tag_calls, [])

    def test_verified_batch_parallel_determinism_summary_ordering_and_fail_closed(self):
        presets = ["windows-mingw-release", "linux-gcc-debug", "linux-clang-tsan", "linux-gcc-control"]
        ordered = sorted(presets)
        artifact_ids = {p: 100 + idx for idx, p in enumerate(presets)}
        plan = dict(
            action="inspect-from-run",
            sha=SHA,
            run_id=501,
            number=15,
            epoch=1,
            artifacts=artifact_ids,
        )

        # 1. Concurrent execution across >=2 workers, isolated root/<preset> dirs, and deterministic
        #    sorted summary emission even when a later-sorted preset finishes before an earlier one.
        barrier = threading.Barrier(2, timeout=5)
        later_done = threading.Event()
        seen_dirs = {}
        seen_lock = threading.Lock()
        main_tid = threading.get_ident()
        summary_tids = []

        def make_zip_bytes(preset):
            meta = dict(entry(preset, 15), source_run_id=501, size_bytes=len(preset.encode("utf-8")) + 10)
            del meta["digest"], meta["published_at"]
            buf = io.BytesIO()
            with zipfile.ZipFile(buf, "w") as zf:
                zf.writestr("metadata.json", json.dumps(meta))
                zf.writestr(oci.ARCHIVE, b"x" * meta["size_bytes"])
            return buf.getvalue()

        zips = {p: make_zip_bytes(p) for p in presets}
        id_to_preset = {aid: p for p, aid in artifact_ids.items()}

        def fake_api(endpoint, *, output=subprocess.PIPE):
            aid = int(endpoint.split("/")[1])
            preset = id_to_preset[aid]
            if preset in (ordered[0], ordered[-1]):
                barrier.wait()
            if preset == ordered[-1]:
                later_done.set()
            elif preset == ordered[0]:
                self.assertTrue(later_done.wait(timeout=5), "later preset should complete first")
            output.write(zips[preset])
            output.seek(0)

        def fake_verify(path, expected_sha, cap, *, objects_only=False):
            preset = path.parent.name
            with seen_lock:
                seen_dirs[preset] = path.parent
            return dict(objects=10 + ordered.index(preset), expanded_bytes=2000 + ordered.index(preset))

        orig_summary = writer.summary

        def tracking_summary(message):
            summary_tids.append(threading.get_ident())
            orig_summary(message)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "batch"
            root.mkdir()
            summary_path = Path(tmp) / "step-summary.md"
            with mock.patch.dict(os.environ, GITHUB_STEP_SUMMARY=str(summary_path)), \
                    mock.patch.object(writer, "api", side_effect=fake_api), \
                    mock.patch.object(oci, "verify_archive", side_effect=fake_verify), \
                    mock.patch.object(writer, "require_adopted_windows") as adopted, \
                    mock.patch.object(writer, "summary", side_effect=tracking_summary), \
                    redirect_stdout(io.StringIO()):
                batch = writer.verified_batch(plan, root)
            self.assertEqual(list(batch), ordered)
            for preset in ordered:
                self.assertEqual(seen_dirs[preset], root / preset)
            adopted.assert_called_once_with(batch)
            self.assertEqual(summary_tids, [main_tid] * len(ordered))
            lines = summary_path.read_text(encoding="utf-8").splitlines()
            self.assertEqual(
                [line.split("|")[1].strip() for line in lines],
                ordered,
            )

        # 2. Any failure in verified_batch fails closed BEFORE guard() or any registry write/stage/tag.
        fail_barrier = threading.Barrier(2, timeout=5)
        fail_plan = dict(
            action="publish-from-run",
            sha=SHA,
            run_id=502,
            number=16,
            epoch=1,
            artifacts={p: idx for idx, p in enumerate(presets, 1)},
        )
        first = oci.build_channel_manifest(CONFIG, None, "", {p: entry(p) for p in policy.PRESET_SPECS})

        def failing_download(directory, preset, artifact_id, cur_plan):
            directory.mkdir()
            if preset in (ordered[0], ordered[2]):
                fail_barrier.wait()
            if preset == ordered[2]:
                raise ValueError("corrupt candidate archive")
            return entry(preset, 16)

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            registry = oci.Registry(CONFIG)
            registry.resolve = mock.Mock(return_value=D1)
            registry.channel = mock.Mock(return_value=first)
            registry.run = mock.Mock()
            registry.snapshot = mock.Mock()
            guard = mock.Mock()
            check_tip = mock.Mock()
            with mock.patch.dict(os.environ, GITHUB_RUN_ID="502", GITHUB_RUN_ATTEMPT="1", GITHUB_STEP_SUMMARY=""), \
                    mock.patch.object(writer, "download", side_effect=failing_download), \
                    mock.patch.object(writer, "summary") as mock_summary:
                with self.assertRaisesRegex(ValueError, "corrupt candidate archive"):
                    writer.publish(registry, CONFIG, fail_plan, root, guard, check_tip=check_tip)
            guard.assert_not_called()
            check_tip.assert_not_called()
            registry.run.assert_not_called()
            registry.snapshot.assert_not_called()
            mock_summary.assert_not_called()

        # 3. Single-preset batch stays sequential (no ThreadPoolExecutor created).
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(writer, "download", return_value=entry(LINUX, 15)), \
                mock.patch.object(writer, "require_adopted_windows"), \
                mock.patch.object(writer.concurrent.futures, "ThreadPoolExecutor") as pool_cls:
            single = writer.verified_batch(dict(plan, artifacts={LINUX: 7}), Path(tmp))
            self.assertEqual(list(single), [LINUX])
            pool_cls.assert_not_called()

    def test_publish_emits_monotonic_stage_timings(self):
        first = oci.build_channel_manifest(CONFIG, None, "", {p: entry(p) for p in policy.PRESET_SPECS})
        staged = "sha256:" + "8" * 64
        batch_presets = ["linux-gcc-debug", "linux-clang-tsan"]
        plan = dict(
            action="publish-from-run",
            sha=SHA,
            run_id=601,
            number=18,
            epoch=1,
            artifacts={p: idx for idx, p in enumerate(batch_presets, 1)},
        )

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "pub"
            root.mkdir()
            summary_path = Path(tmp) / "summary.md"
            registry = oci.Registry(CONFIG)
            registry.resolve = mock.Mock(side_effect=[D1, D1])
            registry.snapshot = mock.Mock()
            registry.channel = lambda digest: oci.load(root / oci.CHANNEL) if digest == staged else first

            def fake_run(*args, **kwargs):
                if args[0] == "push":
                    return json.dumps({"digest": staged if args[1].endswith("-channel") else D2}).encode()
                self.assertEqual(args, ("tag", f"{registry.repo}@{staged}", "current"))
                return b""

            registry.run = fake_run
            # Monotonic sequence: t_total=100, verified(101..104.5), stage(105..112.25), channel_and_tag(113..115.5), t_all=115.5
            ticks = iter([100.0, 101.0, 104.5, 105.0, 112.25, 113.0, 115.5, 115.5])
            with mock.patch.dict(os.environ, GITHUB_RUN_ID="601", GITHUB_RUN_ATTEMPT="1",
                                 GITHUB_STEP_SUMMARY=str(summary_path)), \
                    mock.patch.object(writer, "download", side_effect=lambda d, p, *a: entry(p, 18)), \
                    mock.patch.object(writer, "require_adopted_windows"), \
                    mock.patch.object(writer.time, "monotonic", side_effect=lambda: next(ticks)), \
                    redirect_stdout(io.StringIO()) as stdout_buf:
                writer.publish(registry, CONFIG, plan, root, lambda: None, check_tip=lambda: None)
            expected_line = (
                "Publish timings: action=publish-from-run, presets=2, "
                "verified_batch=3.50s, stage=7.25s, channel_and_tag=2.50s, total=15.50s."
            )
            self.assertIn(expected_line, stdout_buf.getvalue().splitlines())
            self.assertIn(expected_line, summary_path.read_text(encoding="utf-8").splitlines())

        # Rollback path emits verify_rollback, channel_and_tag, and total without crashing on absent stage.
        second = oci.build_channel_manifest(CONFIG, first, D1, {LINUX: dict(entry(LINUX, 12), digest=D2)})
        rollback_plan = dict(action="rollback", target=D1, epoch=1)
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp) / "rb"
            root.mkdir()
            summary_path = Path(tmp) / "rb-summary.md"
            registry = oci.Registry(CONFIG)
            registry.resolve = mock.Mock(side_effect=[D2, D2])
            registry.snapshot = mock.Mock()
            registry.channel = lambda digest: (
                oci.load(root / oci.CHANNEL) if digest == staged else (first if digest == D1 else second)
            )
            registry.run = lambda *args, **kwargs: (
                json.dumps({"digest": staged}).encode() if args[0] == "push" else b""
            )
            rb_ticks = iter([200.0, 201.0, 205.25, 206.0, 208.0, 208.0])
            with mock.patch.dict(os.environ, GITHUB_RUN_ID="602", GITHUB_RUN_ATTEMPT="1",
                                 GITHUB_STEP_SUMMARY=str(summary_path)), \
                    mock.patch.object(writer.time, "monotonic", side_effect=lambda: next(rb_ticks)), \
                    redirect_stdout(io.StringIO()) as stdout_buf:
                writer.publish(registry, CONFIG, rollback_plan, root, lambda: None, check_tip=lambda: None)
            expected_rb = (
                "Publish timings: action=rollback, presets=9, "
                "verify_rollback=4.25s, channel_and_tag=2.00s, total=8.00s."
            )
            self.assertIn(expected_rb, stdout_buf.getvalue().splitlines())
            self.assertIn(expected_rb, summary_path.read_text(encoding="utf-8").splitlines())

    def test_publish_forward_main_commit_tolerance_and_kill_switch(self):
        sha2 = "b" * 40
        workflow = dict(id=15, path=writer.WORKFLOW)
        run_data = dict(
            status="completed", id=100, workflow_id=15, path=writer.WORKFLOW, event="push", head_branch="main",
            head_repository=dict(full_name=oci.REPO, id=123), head_sha=SHA, conclusion="success",
            run_number=17, run_attempt=1, created_at="2026-09-01T00:00:00Z",
        )
        jobs = [dict(id=n, name=name, run_id=100, head_sha=SHA, conclusion="success", run_attempt=1)
                for n, name in enumerate(sorted(writer.CHECKS), 1)]
        artifact = dict(
            id=35, name=writer.PREFIX + LINUX, expired=False, size_in_bytes=123,
            workflow_run=dict(id=100, head_sha=SHA, head_branch="main", head_repository_id=123),
        )
        event = {"workflow_run": run_data.copy()}
        plan = dict(head=SHA, epoch=1, action="publish-from-run", run_id=100, number=17, sha=SHA,
                    artifacts={LINUX: 35}, config=CONFIG)
        first = oci.build_channel_manifest(CONFIG, None, "", {WINDOWS: entry(WINDOWS, 10)})
        staged = "sha256:" + "5" * 64

        def run_scenario(*, remote_tip, compare_resp, remote_cfg, add_newer_run=False):
            tag_calls = []
            state = {"tip": SHA, "staged_once": False}
            runs = [run_data]
            captured_tmp = []

            def fake_api(endpoint):
                if endpoint == "workflows/ci.yml":
                    return workflow
                if endpoint == "runs/100":
                    return run_data
                if endpoint.startswith("runs/100/attempts/1/jobs?"):
                    return dict(total_count=len(jobs), jobs=jobs)
                if endpoint.startswith("runs/100/artifacts?"):
                    return dict(total_count=1, artifacts=[artifact])
                if endpoint.startswith("runs/101/attempts/1/jobs?"):
                    newer_jobs = [dict(j, run_id=101, head_sha=remote_tip) for j in jobs]
                    return dict(total_count=len(newer_jobs), jobs=newer_jobs)
                if endpoint.startswith("runs/101/artifacts?"):
                    newer_art = dict(
                        artifact,
                        id=36,
                        workflow_run=dict(id=101, head_sha=remote_tip, head_branch="main", head_repository_id=123),
                    )
                    return dict(total_count=1, artifacts=[newer_art])
                if endpoint.startswith("workflows/15/runs?branch=main&event=push&status=success"):
                    return dict(total_count=len(runs), workflow_runs=runs)
                self.fail(endpoint)

            def fake_git(*args):
                if args in (("rev-parse", "HEAD"), ("rev-parse", "origin/main")):
                    return SHA
                if args == ("ls-remote", "origin", oci.MAIN):
                    return f"{state['tip']}\t{oci.MAIN}"
                if args[:2] == ("merge-base", "--is-ancestor"):
                    return ""
                self.fail(f"unexpected git call: {args!r}")

            def fake_repo_api(endpoint, *, accept=None):
                if endpoint.startswith("compare/"):
                    if isinstance(compare_resp, Exception):
                        raise compare_resp
                    return compare_resp
                if endpoint.startswith("contents/.github/ccache-ci.json?ref="):
                    if isinstance(remote_cfg, Exception):
                        raise remote_cfg
                    return json.dumps(remote_cfg).encode("utf-8")
                self.fail(f"unexpected repo_api call: {endpoint!r}")

            real_registry = oci.Registry

            def make_registry(cfg):
                reg = real_registry(cfg)
                reg.resolve = mock.Mock(side_effect=[D1, D1])
                reg.snapshot = mock.Mock()
                reg.channel = lambda digest: oci.load(Path(captured_tmp[0]) / oci.CHANNEL) if digest == staged else first

                def fake_run(*args, **kwargs):
                    if args[0] == "push":
                        if not state["staged_once"]:
                            state["staged_once"] = True
                            state["tip"] = remote_tip
                            if add_newer_run:
                                runs.append(dict(run_data, id=101, run_number=18, head_sha=remote_tip))
                        return json.dumps({"digest": staged if args[1].endswith("-channel") else D2}).encode()
                    if args[0] == "tag":
                        tag_calls.append(args)
                        return b""
                    self.fail(f"unexpected oras command: {args!r}")

                reg.run = fake_run
                return reg

            orig_tempdir = tempfile.TemporaryDirectory

            class CapturingTempDir(orig_tempdir):
                def __enter__(self):
                    path = super().__enter__()
                    if not captured_tmp:
                        captured_tmp.append(path)
                    return path

            with mock.patch.object(sys, "argv", ["publisher", "publish"]), \
                    mock.patch.dict(os.environ, PUBLISH_PLAN=json.dumps(plan),
                                    GITHUB_EVENT_NAME="workflow_run", GITHUB_EVENT_PATH="event",
                                    GITHUB_SHA=SHA, GITHUB_REPOSITORY=oci.REPO, GITHUB_REF=oci.MAIN,
                                    GITHUB_RUN_ID="401", GITHUB_RUN_ATTEMPT="1", GITHUB_STEP_SUMMARY=""), \
                    mock.patch.object(writer, "load", return_value=event), \
                    mock.patch.object(writer, "api", side_effect=fake_api), \
                    mock.patch.object(writer, "git", side_effect=fake_git), \
                    mock.patch.object(writer, "repo_api", side_effect=fake_repo_api), \
                    mock.patch.object(writer, "summary"), \
                    mock.patch.object(writer, "download", return_value=entry(LINUX, 17)), \
                    mock.patch.object(oci, "Registry", side_effect=make_registry), \
                    mock.patch.object(writer.tempfile, "TemporaryDirectory", CapturingTempDir):
                try:
                    writer.main()
                except Exception:
                    self.assertEqual(tag_calls, [])
                    raise
            return tag_calls

        # (1) Unrelated forward main commit with identical config and no newer completed CI -> succeeds!
        tags = run_scenario(
            remote_tip=sha2,
            compare_resp={"status": "ahead", "ahead_by": 1, "behind_by": 0},
            remote_cfg=CONFIG,
        )
        self.assertEqual(len(tags), 1)

        # (2) Kill-switch: live .github/ccache-ci.json flips publish_enabled or publish_epoch -> aborts (0 tags)!
        for label, bad_cfg in (
            ("publish_disabled", dict(CONFIG, publish_enabled=False)),
            ("epoch_bumped", dict(CONFIG, publish_epoch=2)),
        ):
            with self.subTest(kill_switch=label), self.assertRaisesRegex(ValueError, "live ccache configuration changed"):
                run_scenario(
                    remote_tip=sha2,
                    compare_resp={"status": "ahead", "ahead_by": 1, "behind_by": 0},
                    remote_cfg=bad_cfg,
                )

        # (3) Diverged / behind / API error -> aborts immediately (0 tags)!
        for label, resp, exc_type in (
            ("diverged", {"status": "diverged", "behind_by": 1}, ValueError),
            ("behind", {"status": "behind", "behind_by": 1}, ValueError),
            ("compare-api-error", subprocess.CalledProcessError(1, ["gh", "api"]), subprocess.CalledProcessError),
        ):
            with self.subTest(compare_failure=label), self.assertRaises(exc_type):
                run_scenario(remote_tip=sha2, compare_resp=resp, remote_cfg=CONFIG)

        # (4) Newer completed eligible main CI run -> aborts immediately (0 tags)!
        with self.assertRaisesRegex(ValueError, "source, configuration or artifacts changed"):
            run_scenario(
                remote_tip=sha2,
                compare_resp={"status": "ahead", "ahead_by": 1, "behind_by": 0},
                remote_cfg=CONFIG,
                add_newer_run=True,
            )

    def test_publish_aborts_when_config_changes_between_preflight_and_publish_checkout(self):
        sha2 = "b" * 40
        workflow = dict(id=15, path=writer.WORKFLOW)
        run_data = dict(
            status="completed", id=100, workflow_id=15, path=writer.WORKFLOW, event="push", head_branch="main",
            head_repository=dict(full_name=oci.REPO, id=123), head_sha=SHA, conclusion="success",
            run_number=17, run_attempt=1, created_at="2026-09-01T00:00:00Z",
        )
        jobs = [dict(id=n, name=name, run_id=100, head_sha=SHA, conclusion="success", run_attempt=1)
                for n, name in enumerate(sorted(writer.CHECKS), 1)]
        artifact = dict(
            id=35, name=writer.PREFIX + LINUX, expired=False, size_in_bytes=123,
            workflow_run=dict(id=100, head_sha=SHA, head_branch="main", head_repository_id=123),
        )
        event = {"workflow_run": run_data.copy()}

        def fake_api(endpoint):
            if endpoint == "workflows/ci.yml":
                return workflow
            if endpoint == "runs/100":
                return run_data
            if endpoint.startswith("runs/100/attempts/1/jobs?"):
                return dict(total_count=len(jobs), jobs=jobs)
            if endpoint.startswith("runs/100/artifacts?"):
                return dict(total_count=1, artifacts=[artifact])
            if endpoint.startswith("workflows/15/runs?branch=main&event=push&status=success"):
                return dict(total_count=1, workflow_runs=[run_data])
            self.fail(endpoint)

        def make_git(tip):
            def fake_git(*args):
                if args in (("rev-parse", "HEAD"), ("rev-parse", "origin/main")):
                    return tip
                if args == ("ls-remote", "origin", oci.MAIN):
                    return f"{tip}\t{oci.MAIN}"
                if args[:2] == ("merge-base", "--is-ancestor"):
                    return ""
                self.fail(f"unexpected git call: {args!r}")
            return fake_git

        # 1. Preflight runs at SHA with CONFIG (retention_count=3, ccache_source="ghcr") and binds full config in plan.
        with mock.patch.dict(os.environ, GITHUB_EVENT_NAME="workflow_run", GITHUB_EVENT_PATH="event",
                             GITHUB_SHA=SHA, GITHUB_REPOSITORY=oci.REPO, GITHUB_REF=oci.MAIN), \
                mock.patch.object(writer, "load", return_value=event), \
                mock.patch.object(writer, "api", side_effect=fake_api), \
                mock.patch.object(writer, "git", side_effect=make_git(SHA)), \
                mock.patch.object(oci, "read_config", return_value=dict(CONFIG)):
            plan = writer.preflight()
        self.assertEqual(plan["config"], CONFIG)

        # 2. Before publish checkout, main advances to sha2 changing retention_count (3 -> 2) or ccache_source (ghcr -> cache).
        #    Even though the writer checks out sha2 where local == live config, writer.main() aborts with 0 oras tag calls.
        for label, mutated_cfg in (
            ("retention_count", dict(CONFIG, retention_count=2)),
            ("ccache_source", dict(CONFIG, ccache_source="cache")),
        ):
            tag_calls = []
            registry_ctor = mock.Mock(side_effect=lambda *a, **kw: tag_calls.append((a, kw)))
            with self.subTest(change=label), \
                    mock.patch.object(sys, "argv", ["publisher", "publish"]), \
                    mock.patch.dict(os.environ, PUBLISH_PLAN=json.dumps(plan),
                                    GITHUB_EVENT_NAME="workflow_run", GITHUB_EVENT_PATH="event",
                                    GITHUB_SHA=sha2, GITHUB_REPOSITORY=oci.REPO, GITHUB_REF=oci.MAIN,
                                    GITHUB_RUN_ID="402", GITHUB_RUN_ATTEMPT="1", GITHUB_STEP_SUMMARY=""), \
                    mock.patch.object(writer, "load", return_value=event), \
                    mock.patch.object(writer, "api", side_effect=fake_api), \
                    mock.patch.object(writer, "git", side_effect=make_git(sha2)), \
                    mock.patch.object(oci, "read_config", return_value=mutated_cfg), \
                    mock.patch.object(oci, "Registry", registry_ctor), \
                    self.assertRaisesRegex(ValueError, "source, configuration or artifacts changed"):
                writer.main()
            self.assertEqual(tag_calls, [])
            registry_ctor.assert_not_called()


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
        self.settings = dict(CONFIG, publish_enabled=True, ccache_source="ghcr")
        self.enterContext(mock.patch.dict(os.environ, GITHUB_EVENT_NAME="workflow_run", GITHUB_EVENT_PATH="event",
                                          GITHUB_SHA=SHA))
        self.enterContext(mock.patch.object(writer, "load", return_value=self.event))
        self.enterContext(mock.patch.object(writer, "live_config", return_value=(SHA, self.settings)))
        self.repo_api = self.enterContext(mock.patch.object(
            writer, "repo_api", return_value={"status": "diverged", "behind_by": 1}))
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
        if endpoint.startswith("runs/101/attempts/1/jobs?"):
            newer_jobs = [dict(j, run_id=101) for j in self.jobs]
            return dict(total_count=len(newer_jobs), jobs=newer_jobs)
        if endpoint.startswith("runs/101/artifacts?"):
            newer_art = dict(self.artifact, id=36, workflow_run=dict(self.artifact["workflow_run"], id=101))
            return dict(total_count=1, artifacts=[newer_art])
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

    def test_inspection_and_bootstrap_require_all_nine_without_automatic_writes(self):
        self.settings["ccache_source"] = "cache"
        self.assertEqual(writer.preflight(), {})
        self.api.assert_not_called()
        os.environ["GITHUB_EVENT_NAME"] = "workflow_dispatch"
        self.event["inputs"] = dict(action="publish-from-run", run_id="100")
        with self.assertRaisesRegex(ValueError, "wrong phase"):
            writer.preflight()
        ids = {p: i for i, p in enumerate(oci.PRESET_SPECS, 1)}
        for action in ("bootstrap", "inspect-from-run"):
            self.event["inputs"] = dict(action=action)
            with self.assertRaisesRegex(ValueError, "source run ID"):
                writer.preflight()
            self.event["inputs"]["source_run_id"] = "100"
            for bad in ({}, {k: v for k, v in ids.items() if k != LINUX}, dict(ids, **{LINUX: ids[WINDOWS]})):
                with mock.patch.object(writer, "artifacts", return_value=bad), self.assertRaisesRegex(
                        ValueError, "nine distinct"):
                    writer.preflight()
            with mock.patch.object(writer, "artifacts", return_value=ids):
                self.assertEqual(writer.preflight()["artifacts"], ids)
                with mock.patch.dict(os.environ, GITHUB_SHA="b" * 40), self.assertRaisesRegex(
                        ValueError, "wrong phase or stale main tip"):
                    writer.preflight()
        batch = {p: entry(p) for p in ids}
        with (mock.patch.object(writer, "artifacts", return_value=ids),
              mock.patch.object(sys, "argv", ["publisher", "preflight"]),
              mock.patch.object(writer, "verified_batch", return_value=batch) as inspect,
              mock.patch.object(oci, "write_outputs") as output, mock.patch.object(writer, "summary"),
              mock.patch.object(oci, "Registry") as registry):
            writer.main()
            inspect.assert_called_once()
            registry.assert_not_called()
            output.assert_called_once_with(dict(should_publish=False, plan={}))
        self.event["inputs"] = dict(action="verify-restore")
        self.assertEqual(writer.preflight(), {})

    def test_inspection_and_bootstrap_accept_latest_eligible_main_ancestor(self):
        self.settings["ccache_source"] = "cache"
        os.environ["GITHUB_EVENT_NAME"] = "workflow_dispatch"
        ancestor = "d" * 40
        self.run_data["head_sha"] = ancestor
        for job in self.jobs:
            job["head_sha"] = ancestor
        ids = {p: i for i, p in enumerate(oci.PRESET_SPECS, 1)}
        candidate_artifacts = [
            dict(id=aid, name=writer.PREFIX + preset, expired=False, size_in_bytes=123,
                 workflow_run=dict(id=100, head_sha=ancestor, head_branch="main", head_repository_id=123))
            for preset, aid in ids.items()
        ]
        base_response = self.response

        def response_with_all_nine(endpoint):
            if endpoint.startswith("runs/100/artifacts?"):
                return dict(total_count=len(candidate_artifacts), artifacts=candidate_artifacts)
            return base_response(endpoint)

        self.api.side_effect = response_with_all_nine
        for action in ("inspect-from-run", "bootstrap"):
            self.event["inputs"] = dict(action=action, source_run_id="100")
            self.git.reset_mock()
            self.git.side_effect = None
            plan = writer.preflight()
            self.assertEqual(plan["action"], action)
            self.assertEqual(plan["head"], SHA)
            self.assertEqual(plan["sha"], ancestor)
            self.assertEqual(plan["artifacts"], ids)
            self.git.assert_called_once_with("merge-base", "--is-ancestor", ancestor, "origin/main")
            with self.subTest(action=action, case="non-ancestor"):
                self.git.side_effect = subprocess.CalledProcessError(1, ["git", "merge-base"])
                with self.assertRaises(subprocess.CalledProcessError):
                    writer.preflight()
                self.git.side_effect = None
            with self.subTest(action=action, case="superseded"):
                self.runs.append(dict(self.run_data, id=101, run_number=18, head_sha=SHA))
                try:
                    with self.assertRaisesRegex(ValueError, "newer successful main CI supersedes this run"):
                        writer.preflight()
                finally:
                    self.runs.pop()
            with self.subTest(action=action, case="stale-checkout"), \
                    mock.patch.dict(os.environ, GITHUB_SHA="b" * 40), \
                    self.assertRaisesRegex(ValueError, "wrong phase or stale main tip"):
                writer.preflight()

    def test_bootstrap_rechecks_guard_after_list_tags_and_blocks_superseded_ancestor(self):
        self.settings["ccache_source"] = "cache"
        os.environ["GITHUB_EVENT_NAME"] = "workflow_dispatch"
        ancestor = "d" * 40
        self.run_data["head_sha"] = ancestor
        for job in self.jobs:
            job["head_sha"] = ancestor
        ids = {p: i for i, p in enumerate(oci.PRESET_SPECS, 1)}
        candidate_artifacts = [
            dict(id=aid, name=writer.PREFIX + preset, expired=False, size_in_bytes=123,
                 workflow_run=dict(id=100, head_sha=ancestor, head_branch="main", head_repository_id=123))
            for preset, aid in ids.items()
        ]
        base_response = self.response

        def response_with_all_nine(endpoint):
            if endpoint.startswith("runs/100/artifacts?"):
                return dict(total_count=len(candidate_artifacts), artifacts=candidate_artifacts)
            return base_response(endpoint)

        self.api.side_effect = response_with_all_nine
        self.event["inputs"] = dict(action="bootstrap", source_run_id="100")
        plan = writer.preflight()
        staged = "sha256:" + "3" * 64
        tag_calls = []
        list_tags_calls = 0

        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(
                os.environ, GITHUB_RUN_ID="201", GITHUB_RUN_ATTEMPT="1", GITHUB_STEP_SUMMARY=""), \
                mock.patch.object(writer, "summary"), \
                mock.patch.object(writer, "require_adopted_windows"), \
                mock.patch.object(writer, "download", side_effect=lambda directory, p, *args: entry(p, 17)):
            root = Path(tmp)
            registry = oci.Registry(self.settings)
            registry.resolve = mock.Mock(side_effect=["", ""])
            registry.snapshot = mock.Mock()
            registry.channel = lambda digest: oci.load(root / oci.CHANNEL) if digest == staged else self.fail(digest)

            def run(*args, **kwargs):
                if args[0] == "push":
                    return json.dumps({"digest": staged if args[1].endswith("-channel") else D2}).encode()
                if args[0] == "tag":
                    tag_calls.append(args)
                    return b""
                self.fail(f"unexpected oras command: {args!r}")

            def list_tags():
                nonlocal list_tags_calls
                list_tags_calls += 1
                # A newer eligible successful main CI run finishes while origin/main tip stays unchanged.
                self.runs.append(dict(self.run_data, id=101, run_number=18, head_sha=SHA))
                return ["stage-201-1-channel"]

            registry.run = run
            registry.list_tags = list_tags

            def guard():
                oci.require(plan and writer.preflight() == plan, "source, configuration or artifacts changed")

            check_tip = mock.Mock(side_effect=lambda: oci.require(
                writer.live_config() == (plan["head"], self.settings), "main tip or configuration changed"))

            with self.assertRaisesRegex(ValueError, "newer successful main CI supersedes this run"):
                writer.publish(registry, self.settings, plan, root, guard, check_tip=check_tip)
            self.assertEqual(list_tags_calls, 1)
            self.assertEqual(tag_calls, [])
            check_tip.assert_not_called()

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


@unittest.skipUnless(shutil.which("openssl"), "requires openssl for local HTTPS mock registry")
class RegistryTagListHTTPS(unittest.TestCase):
    REPO_PATH = "rahanahu/vehicle-sil-ccache-ci"
    EXPECTED_BASIC = base64.b64encode(b"ci-actor:secret-token").decode("ascii")

    @classmethod
    def setUpClass(cls):
        cls._tmp = tempfile.TemporaryDirectory()
        root = Path(cls._tmp.name)
        cls.cert = root / "cert.pem"
        cls.key = root / "key.pem"
        subprocess.run(
            [
                "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes",
                "-keyout", str(cls.key), "-out", str(cls.cert),
                "-days", "1", "-subj", "/CN=127.0.0.1",
                "-addext", "subjectAltName=IP:127.0.0.1,DNS:localhost",
            ],
            check=True,
            capture_output=True,
        )
        cls.oras_config = root / "oras.json"
        cls.oras_config.write_text(
            json.dumps({"auths": {"ghcr.io": {"auth": cls.EXPECTED_BASIC}}}),
            encoding="utf-8",
        )

    @classmethod
    def tearDownClass(cls):
        cls._tmp.cleanup()

    def _start_server(self, handler_fn):
        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                status, headers, body = handler_fn(self.path, self.headers)
                if isinstance(body, str):
                    body = body.encode("utf-8")
                self.send_response(status)
                has_framing = any(k.lower() in ("content-length", "transfer-encoding") for k, _ in headers)
                for k, v in headers:
                    self.send_header(k, v)
                if not has_framing:
                    self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, format, *args):
                return

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
        ctx.load_cert_chain(certfile=str(self.cert), keyfile=str(self.key))
        server.socket = ctx.wrap_socket(server.socket, server_side=True)
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()

        def cleanup():
            server.shutdown()
            server.server_close()
            thread.join(timeout=5)

        self.addCleanup(cleanup)
        port = server.server_address[1]
        return f"https://127.0.0.1:{port}"

    def _registry(self, base_url, *, use_token_env=False):
        env_patch = {
            "SSL_CERT_FILE": str(self.cert),
            "NO_PROXY": "127.0.0.1,localhost",
            "no_proxy": "127.0.0.1,localhost",
        }
        if use_token_env:
            env_patch.update(ORAS_CONFIG="", GHCR_TOKEN="secret-token", GITHUB_ACTOR="ci-actor")
        else:
            env_patch.update(ORAS_CONFIG=str(self.oras_config), GHCR_TOKEN="")
        patcher = mock.patch.dict(os.environ, env_patch)
        patcher.start()
        self.addCleanup(patcher.stop)
        reg = oci.Registry(CONFIG)
        reg.api_base = base_url
        return reg

    def _bearer_handler(self, tag_responder):
        token = "valid-bearer-token"
        state = {"base": ""}

        def handle(path, headers):
            if path.startswith("/token"):
                if headers.get("Authorization") != f"Basic {self.EXPECTED_BASIC}":
                    return 401, [("Content-Type", "application/json")], '{"errors":[{"code":"UNAUTHORIZED"}]}'
                return 200, [("Content-Type", "application/json")], json.dumps({"token": token})
            if headers.get("Authorization") != f"Bearer {token}":
                challenge = (
                    f'Bearer realm="{state["base"]}/token",service="ghcr.io",'
                    f'scope="repository:{self.REPO_PATH}:pull"'
                )
                return 401, [("WWW-Authenticate", challenge), ("Content-Type", "application/json")], (
                    '{"errors":[{"code":"UNAUTHORIZED"}]}'
                )
            return tag_responder(path, headers)

        return handle, state

    def test_rejects_http_200_error_envelopes_malformed_json_and_bad_404s(self):
        cases = [
            ("200 DENIED error envelope", 200, [("Content-Type", "application/json")],
             json.dumps({"errors": [{"code": "DENIED", "message": "denied"}]}), ValueError),
            ("200 empty object", 200, [("Content-Type", "application/json")], "{}", ValueError),
            ("200 missing tags", 200, [("Content-Type", "application/json")],
             json.dumps({"name": self.REPO_PATH}), ValueError),
            ("200 null tags", 200, [("Content-Type", "application/json")],
             json.dumps({"name": self.REPO_PATH, "tags": None}), ValueError),
            ("200 wrong name", 200, [("Content-Type", "application/json")],
             json.dumps({"name": "other/repo", "tags": []}), ValueError),
            ("200 errors alongside tags", 200, [("Content-Type", "application/json")],
             json.dumps({"name": self.REPO_PATH, "tags": ["stage-1-1-channel"],
                         "errors": [{"code": "DENIED"}]}), ValueError),
            ("200 non-string tag", 200, [("Content-Type", "application/json")],
             json.dumps({"name": self.REPO_PATH, "tags": [123]}), ValueError),
            ("200 plain text", 200, [("Content-Type", "text/plain")],
             json.dumps({"name": self.REPO_PATH, "tags": []}), ValueError),
            ("200 malformed json", 200, [("Content-Type", "application/json")], "{not-json", ValueError),
            ("404 plain text", 404, [("Content-Type", "text/plain")], "404 page not found", ValueError),
            ("404 MANIFEST_UNKNOWN", 404, [("Content-Type", "application/json")],
             json.dumps({"errors": [{"code": "MANIFEST_UNKNOWN"}]}), ValueError),
            ("404 NAME_UNKNOWN + DENIED", 404, [("Content-Type", "application/json")],
             json.dumps({"errors": [{"code": "NAME_UNKNOWN"}, {"code": "DENIED"}]}), ValueError),
            ("404 NAME_UNKNOWN + UNAUTHORIZED", 404, [("Content-Type", "application/json")],
             json.dumps({"errors": [{"code": "NAME_UNKNOWN"}, {"code": "UNAUTHORIZED"}]}), ValueError),
            ("404 NAME_UNKNOWN + MANIFEST_UNKNOWN", 404, [("Content-Type", "application/json")],
             json.dumps({"errors": [{"code": "NAME_UNKNOWN"}, {"code": "MANIFEST_UNKNOWN"}]}), ValueError),
            ("404 NAME_UNKNOWN + TOOMANYREQUESTS", 404, [("Content-Type", "application/json")],
             json.dumps({"errors": [{"code": "NAME_UNKNOWN"}, {"code": "TOOMANYREQUESTS"}]}), ValueError),
            ("404 NAME_UNKNOWN + UNKNOWN", 404, [("Content-Type", "application/json")],
             json.dumps({"errors": [{"code": "NAME_UNKNOWN"}, {"code": "UNKNOWN"}]}), ValueError),
            ("404 NAME_UNKNOWN + missing code", 404, [("Content-Type", "application/json")],
             json.dumps({"errors": [{"code": "NAME_UNKNOWN"}, {"message": "partial"}]}), ValueError),
            ("404 NAME_UNKNOWN alongside tags", 404, [("Content-Type", "application/json")],
             json.dumps({"errors": [{"code": "NAME_UNKNOWN"}], "tags": ["current"]}), ValueError),
            ("404 NAME_UNKNOWN alongside name", 404, [("Content-Type", "application/json")],
             json.dumps({"errors": [{"code": "NAME_UNKNOWN"}], "name": self.REPO_PATH}), ValueError),
            ("403 NAME_UNKNOWN", 403, [("Content-Type", "application/json")],
             json.dumps({"errors": [{"code": "NAME_UNKNOWN"}]}), oci.RegistryTransportError),
            ("429 rate limit", 429, [("Content-Type", "application/json")],
             json.dumps({"errors": [{"code": "TOOMANYREQUESTS"}]}), oci.RegistryTransportError),
            ("500 internal error", 500, [("Content-Type", "application/json")],
             json.dumps({"errors": [{"code": "UNKNOWN"}]}), oci.RegistryTransportError),
        ]
        current_resp = {"value": (500, [], "")}
        handler, state = self._bearer_handler(lambda path, headers: current_resp["value"])
        base = self._start_server(handler)
        state["base"] = base
        reg = self._registry(base)
        for label, status, headers, body, exc_type in cases:
            with self.subTest(label=label):
                current_resp["value"] = (status, headers, body)
                with self.assertRaises(exc_type):
                    reg.list_tags()

    def test_rejects_401_after_auth_and_unauthenticated_absence(self):
        # 401 persisting after bearer auth must fail closed.
        def always_401(path, headers):
            if path.startswith("/token"):
                return 200, [("Content-Type", "application/json")], '{"token":"tok"}'
            return 401, [("WWW-Authenticate", f'Bearer realm="{base}/token"')], '{"errors":[{"code":"UNAUTHORIZED"}]}'

        base = self._start_server(always_401)
        reg = self._registry(base)
        with self.assertRaises(oci.RegistryTransportError) as cm:
            reg.list_tags()
        self.assertFalse(cm.exception.retryable)

        # Unauthenticated 404 NAME_UNKNOWN or 200 empty tags (no auth challenge) must not prove absence.
        for status, body in (
            (404, json.dumps({"errors": [{"code": "NAME_UNKNOWN"}]})),
            (200, json.dumps({"name": self.REPO_PATH, "tags": []})),
        ):
            with self.subTest(unauthenticated_status=status):
                unauth_base = self._start_server(
                    lambda path, headers, s=status, b=body: (s, [("Content-Type", "application/json")], b)
                )
                with self.assertRaisesRegex(ValueError, "unauthenticated"):
                    self._registry(unauth_base).list_tags()

    def test_valid_404_name_unknown_basic_auth_ghcr_token_and_pagination(self):
        # Valid 404 NAME_UNKNOWN with application/json and +json content types.
        for ct in ("application/json; charset=utf-8", "application/vnd.oci.error.v1+json"):
            with self.subTest(content_type=ct):
                handler, state = self._bearer_handler(
                    lambda path, headers, c=ct: (
                        404, [("Content-Type", c)],
                        json.dumps({"errors": [{"code": "NAME_UNKNOWN", "message": "not found"}]}),
                    )
                )
                base = self._start_server(handler)
                state["base"] = base
                self.assertEqual(self._registry(base).list_tags(), [])

        # Valid Basic auth + GHCR_TOKEN fallback.
        def basic_handler(path, headers):
            if headers.get("Authorization") != f"Basic {self.EXPECTED_BASIC}":
                return 401, [("WWW-Authenticate", 'Basic realm="ghcr.io"')], ""
            return 200, [("Content-Type", "application/json")], json.dumps({"name": self.REPO_PATH, "tags": ["old"]})

        basic_base = self._start_server(basic_handler)
        self.assertEqual(self._registry(basic_base, use_token_env=True).list_tags(), ["old"])

        # Valid multi-page pagination (including empty trailing page with no Link header).
        def paged_handler(path, headers):
            query = urllib.parse.parse_qs(urllib.parse.urlsplit(path).query)
            last = query.get("last", [""])[0]
            if not last:
                return 200, [
                    ("Content-Type", "application/json"),
                    ("Link", f'</v2/{self.REPO_PATH}/tags/list?last=t2&n=2>; rel="next"'),
                ], json.dumps({"name": self.REPO_PATH, "tags": ["t1", "t2"]})
            if last == "t2":
                return 200, [
                    ("Content-Type", "application/json"),
                    ("Link", f'</v2/{self.REPO_PATH}/tags/list?last=t3&n=2>; rel="next"'),
                ], json.dumps({"name": self.REPO_PATH, "tags": ["t3"]})
            return 200, [("Content-Type", "application/json")], json.dumps({"name": self.REPO_PATH, "tags": []})

        handler, state = self._bearer_handler(paged_handler)
        base = self._start_server(handler)
        state["base"] = base
        self.assertEqual(self._registry(base).list_tags(), ["t1", "t2", "t3"])

        # Inconsistent pagination cases must fail closed.
        bad_pages = {
            "page2-denied": lambda last: (
                (200, [("Content-Type", "application/json"),
                       ("Link", f'</v2/{self.REPO_PATH}/tags/list?last=t1>; rel="next"')],
                 json.dumps({"name": self.REPO_PATH, "tags": ["t1"]}))
                if not last else
                (200, [("Content-Type", "application/json")], json.dumps({"errors": [{"code": "DENIED"}]}))
            ),
            "page2-404": lambda last: (
                (200, [("Content-Type", "application/json"),
                       ("Link", f'</v2/{self.REPO_PATH}/tags/list?last=t1>; rel="next"')],
                 json.dumps({"name": self.REPO_PATH, "tags": ["t1"]}))
                if not last else
                (404, [("Content-Type", "application/json")], json.dumps({"errors": [{"code": "NAME_UNKNOWN"}]}))
            ),
            "cycle": lambda last: (
                200, [("Content-Type", "application/json"),
                      ("Link", f'</v2/{self.REPO_PATH}/tags/list>; rel="next"')],
                json.dumps({"name": self.REPO_PATH, "tags": ["t1"]}),
            ),
            "duplicate-tag": lambda last: (
                (200, [("Content-Type", "application/json"),
                       ("Link", f'</v2/{self.REPO_PATH}/tags/list?last=t1>; rel="next"')],
                 json.dumps({"name": self.REPO_PATH, "tags": ["t1"]}))
                if not last else
                (200, [("Content-Type", "application/json")], json.dumps({"name": self.REPO_PATH, "tags": ["t1", "t2"]}))
            ),
            "empty-with-next": lambda last: (
                200, [("Content-Type", "application/json"),
                      ("Link", f'</v2/{self.REPO_PATH}/tags/list?last=none>; rel="next"')],
                json.dumps({"name": self.REPO_PATH, "tags": []}),
            ),
            "cross-host-link": lambda last: (
                200, [("Content-Type", "application/json"),
                      ("Link", f'<https://evil.example/v2/{self.REPO_PATH}/tags/list?last=t1>; rel="next"')],
                json.dumps({"name": self.REPO_PATH, "tags": ["t1"]}),
            ),
            "missing-rel": lambda last: (
                200, [("Content-Type", "application/json"),
                      ("Link", f'</v2/{self.REPO_PATH}/tags/list?last=t1>')],
                json.dumps({"name": self.REPO_PATH, "tags": ["t1"]}),
            ),
            "empty-rel": lambda last: (
                200, [("Content-Type", "application/json"),
                      ("Link", f'</v2/{self.REPO_PATH}/tags/list?last=t1>; rel=""')],
                json.dumps({"name": self.REPO_PATH, "tags": ["t1"]}),
            ),
            "valueless-rel": lambda last: (
                200, [("Content-Type", "application/json"),
                      ("Link", f'</v2/{self.REPO_PATH}/tags/list?last=t1>; rel')],
                json.dumps({"name": self.REPO_PATH, "tags": ["t1"]}),
            ),
            "unrecognized-rel": lambda last: (
                200, [("Content-Type", "application/json"),
                      ("Link", f'</v2/{self.REPO_PATH}/tags/list?last=t1>; rel="continuation"')],
                json.dumps({"name": self.REPO_PATH, "tags": ["t1"]}),
            ),
            "extended-rel-star": lambda last: (
                200, [("Content-Type", "application/json"),
                      ("Link", f'</v2/{self.REPO_PATH}/tags/list?last=t1>; rel*=utf-8\'\'next')],
                json.dumps({"name": self.REPO_PATH, "tags": ["t1"]}),
            ),
            "duplicate-rel-param": lambda last: (
                200, [("Content-Type", "application/json"),
                      ("Link", f'</v2/{self.REPO_PATH}/tags/list?last=t1>; rel="prev"; rel="next"')],
                json.dumps({"name": self.REPO_PATH, "tags": ["t1"]}),
            ),
            "duplicate-next-links": lambda last: (
                200, [("Content-Type", "application/json"),
                      ("Link", f'</v2/{self.REPO_PATH}/tags/list?last=t1>; rel="next", '
                               f'</v2/{self.REPO_PATH}/tags/list?last=t2>; rel="next"')],
                json.dumps({"name": self.REPO_PATH, "tags": ["t1"]}),
            ),
            "malformed-link-garbage": lambda last: (
                200, [("Content-Type", "application/json"),
                      ("Link", "not-a-valid-link")],
                json.dumps({"name": self.REPO_PATH, "tags": ["t1"]}),
            ),
            "malformed-trailing-comma": lambda last: (
                200, [("Content-Type", "application/json"),
                      ("Link", f'</v2/{self.REPO_PATH}/tags/list?last=t1>; rel="prev",')],
                json.dumps({"name": self.REPO_PATH, "tags": ["t1"]}),
            ),
            "malformed-unclosed-quote": lambda last: (
                200, [("Content-Type", "application/json"),
                      ("Link", f'</v2/{self.REPO_PATH}/tags/list?last=t1>; rel="next')],
                json.dumps({"name": self.REPO_PATH, "tags": ["t1"]}),
            ),
        }
        for label, fn in bad_pages.items():
            with self.subTest(pagination=label):
                h, st = self._bearer_handler(
                    lambda path, headers, f=fn: f(urllib.parse.parse_qs(urllib.parse.urlsplit(path).query).get("last", [""])[0])
                )
                b = self._start_server(h)
                st["base"] = b
                with self.assertRaises(ValueError):
                    self._registry(b).list_tags()

        # Valid Link headers with whitespace around '=', unquoted rel, and recognized non-next relations.
        for link_hdr in (
            f'</v2/{self.REPO_PATH}/tags/list?last=t1>; rel = "next"',
            f'</v2/{self.REPO_PATH}/tags/list?last=t1>; REL = NEXT',
            f'</v2/{self.REPO_PATH}/tags/list?last=t0>; rel="prev", '
            f'</v2/{self.REPO_PATH}/tags/list?last=t1>; title="a,b;c"; rel = "next"',
        ):
            with self.subTest(valid_link=link_hdr):
                def spaced_handler(path, headers, hdr=link_hdr):
                    query = urllib.parse.parse_qs(urllib.parse.urlsplit(path).query)
                    if not query.get("last"):
                        return 200, [("Content-Type", "application/json"), ("Link", hdr)], (
                            json.dumps({"name": self.REPO_PATH, "tags": ["t1"]})
                        )
                    return 200, [
                        ("Content-Type", "application/json"),
                        ("Link", f'</v2/{self.REPO_PATH}/tags/list?last=t1>; rel="prev", '
                                 f'</v2/{self.REPO_PATH}/tags/list>; rel="first", '
                                 f'</v2/{self.REPO_PATH}/tags/list?last=t2>; rel="last"'),
                    ], json.dumps({"name": self.REPO_PATH, "tags": ["t2"]})

                h, st = self._bearer_handler(spaced_handler)
                b = self._start_server(h)
                st["base"] = b
                self.assertEqual(self._registry(b).list_tags(), ["t1", "t2"])

    def test_bootstrap_rejects_spaced_rel_next_with_current_on_page_2(self):
        # Both initial and final bootstrap tag-list checks must follow `rel = "next"`
        # and detect `current` on page 2, failing closed with zero writes / zero tag switches.
        head_404_trace = (
            f'--> Request #2\n> Request URL: "https://ghcr.io/v2/{self.REPO_PATH}/manifests/current"\n'
            f'> Request method: "HEAD"\n<-- Response #2\n< Response Status: "404 Not Found"\n'
            f'Error response from registry: failed to resolve digest: ghcr.io/{self.REPO_PATH}:current: not found\n'
        )
        plan = dict(action="bootstrap", number=10, epoch=1,
                    artifacts={p: i for i, p in enumerate(policy.PRESET_SPECS, 1)})

        # Case 1: Initial absence proof sees `rel = "next"` leading to `current` on page 2 -> zero pushes.
        def initial_paged(path, headers):
            query = urllib.parse.parse_qs(urllib.parse.urlsplit(path).query)
            if not query.get("last"):
                return 200, [
                    ("Content-Type", "application/json"),
                    ("Link", f'</v2/{self.REPO_PATH}/tags/list?last=old>; rel = "next"'),
                ], json.dumps({"name": self.REPO_PATH, "tags": ["old"]})
            return 200, [("Content-Type", "application/json")], json.dumps({"name": self.REPO_PATH, "tags": ["current"]})

        h1, st1 = self._bearer_handler(initial_paged)
        b1 = self._start_server(h1)
        st1["base"] = b1
        reg1 = self._registry(b1)
        writes1 = []

        def run1(*args, **kwargs):
            if args[0] == "resolve":
                raise subprocess.CalledProcessError(1, ["oras", *args], stderr=head_404_trace.encode())
            writes1.append(args)
            raise AssertionError(f"unexpected write: {args}")

        reg1.run = run1
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.dict(os.environ, GITHUB_RUN_ID="101", GITHUB_RUN_ATTEMPT="1", GITHUB_STEP_SUMMARY=""), \
                mock.patch.object(writer, "download") as download:
            with self.assertRaisesRegex(ValueError, "inconsistent current tag"):
                writer.publish(reg1, BOOTSTRAP_CONFIG, plan, Path(tmp), lambda: None)
            download.assert_not_called()
            self.assertEqual(writes1, [])

        # Case 2: Final bootstrap tag-list check sees `rel = "next"` leading to `current` on page 2 -> zero tag switch.
        calls = {"page1": 0}

        def final_paged(path, headers):
            query = urllib.parse.parse_qs(urllib.parse.urlsplit(path).query)
            if query.get("last"):
                return 200, [("Content-Type", "application/json")], json.dumps({"name": self.REPO_PATH, "tags": ["current"]})
            calls["page1"] += 1
            if calls["page1"] <= 2:
                return 404, [("Content-Type", "application/json")], json.dumps({"errors": [{"code": "NAME_UNKNOWN"}]})
            return 200, [
                ("Content-Type", "application/json"),
                ("Link", f'</v2/{self.REPO_PATH}/tags/list?last=stage-101-1-channel>; rel = "next"'),
            ], json.dumps({"name": self.REPO_PATH, "tags": ["stage-101-1-channel"]})

        h2, st2 = self._bearer_handler(final_paged)
        b2 = self._start_server(h2)
        st2["base"] = b2
        reg2 = self._registry(b2)
        staged = "sha256:" + "3" * 64
        switched = []

        def run2(*args, **kwargs):
            if args[0] == "resolve":
                raise subprocess.CalledProcessError(1, ["oras", *args], stderr=head_404_trace.encode())
            if args[0] == "push":
                return json.dumps({"digest": staged if args[1].endswith("-channel") else D2}).encode()
            switched.append(args)
            raise AssertionError(f"unexpected tag switch: {args}")

        reg2.run = run2
        reg2.snapshot = mock.Mock()
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.dict(os.environ, GITHUB_RUN_ID="101", GITHUB_RUN_ATTEMPT="1", GITHUB_STEP_SUMMARY=""), \
                mock.patch.object(writer, "summary"), \
                mock.patch.object(writer, "require_adopted_windows"), \
                mock.patch.object(writer, "download", side_effect=lambda d, p, *a: entry(p, 10)):
            root = Path(tmp)
            reg2.channel = lambda digest: oci.load(root / oci.CHANNEL)
            with self.assertRaisesRegex(ValueError, "bootstrap"):
                writer.publish(reg2, BOOTSTRAP_CONFIG, plan, root, lambda: None)
            self.assertEqual(calls["page1"], 3)
            self.assertEqual(switched, [])

    def test_rejects_premature_eof_short_content_length_and_bad_framing(self):
        # Premature EOF when declared Content-Length > delivered bytes must fail closed
        # on HTTP 200 (initial & final bootstrap) and HTTP 404.
        short_200_body = json.dumps({"name": self.REPO_PATH, "tags": []})
        short_404_body = json.dumps({"errors": [{"code": "NAME_UNKNOWN"}]})
        for label, status, headers, body, exc_type in (
            ("200 short Content-Length", 200,
             [("Content-Type", "application/json"), ("Content-Length", "500")],
             short_200_body, oci.RegistryTransportError),
            ("404 short Content-Length", 404,
             [("Content-Type", "application/json"), ("Content-Length", "500")],
             short_404_body, oci.RegistryTransportError),
            ("200 truncated chunked body", 200,
             [("Content-Type", "application/json"), ("Transfer-Encoding", "chunked")],
             f"{len(short_200_body):x}\r\n{short_200_body}\r\n", oci.RegistryTransportError),
            ("404 truncated chunked body", 404,
             [("Content-Type", "application/json"), ("Transfer-Encoding", "chunked")],
             f"{len(short_404_body):x}\r\n{short_404_body}\r\n", oci.RegistryTransportError),
            ("200 conflicting Content-Length", 200,
             [("Content-Type", "application/json"),
              ("Content-Length", str(len(short_200_body))), ("Content-Length", "500")],
             short_200_body, oci.RegistryTransportError),
            ("200 negative Content-Length", 200,
             [("Content-Type", "application/json"), ("Content-Length", "-1")],
             short_200_body, oci.RegistryTransportError),
            ("200 non-decimal Content-Length", 200,
             [("Content-Type", "application/json"), ("Content-Length", "abc")],
             short_200_body, oci.RegistryTransportError),
            ("200 oversized Content-Length", 200,
             [("Content-Type", "application/json"), ("Content-Length", str(oci.MAX_TAG_PAGE_BYTES + 1))],
             short_200_body, oci.RegistryTransportError),
            ("404 oversized Content-Length", 404,
             [("Content-Type", "application/json"), ("Content-Length", str(oci.MAX_TAG_PAGE_BYTES + 1))],
             short_404_body, oci.RegistryTransportError),
            ("200 chunked TE with Content-Length", 200,
             [("Content-Type", "application/json"), ("Transfer-Encoding", "chunked"),
              ("Content-Length", str(len(short_200_body)))],
             f"{len(short_200_body):x}\r\n{short_200_body}\r\n0\r\n\r\n", oci.RegistryTransportError),
            ("200 empty TE with Content-Length", 200,
             [("Content-Type", "application/json"), ("Transfer-Encoding", ""),
              ("Content-Length", str(len(short_200_body)))],
             short_200_body, oci.RegistryTransportError),
            ("404 empty TE with Content-Length", 404,
             [("Content-Type", "application/json"), ("Transfer-Encoding", ""),
              ("Content-Length", str(len(short_404_body)))],
             short_404_body, oci.RegistryTransportError),
            ("200 whitespace TE with Content-Length", 200,
             [("Content-Type", "application/json"), ("Transfer-Encoding", "   "),
              ("Content-Length", str(len(short_200_body)))],
             short_200_body, oci.RegistryTransportError),
            ("200 empty TE alone", 200,
             [("Content-Type", "application/json"), ("Transfer-Encoding", "")],
             short_200_body, oci.RegistryTransportError),
            ("404 empty TE alone", 404,
             [("Content-Type", "application/json"), ("Transfer-Encoding", "")],
             short_404_body, oci.RegistryTransportError),
            ("200 unsupported TE", 200,
             [("Content-Type", "application/json"), ("Transfer-Encoding", "gzip, chunked")],
             f"{len(short_200_body):x}\r\n{short_200_body}\r\n0\r\n\r\n", oci.RegistryTransportError),
            ("200 duplicate chunked TE", 200,
             [("Content-Type", "application/json"),
              ("Transfer-Encoding", "chunked"), ("Transfer-Encoding", "chunked")],
             f"{len(short_200_body):x}\r\n{short_200_body}\r\n0\r\n\r\n", oci.RegistryTransportError),
            ("200 bare LF chunked terminator", 200,
             [("Content-Type", "application/json"), ("Transfer-Encoding", "chunked")],
             f"{len(short_200_body):x}\r\n{short_200_body}\r\n0\n\n", oci.RegistryTransportError),
            ("200 invalid chunk data terminator", 200,
             [("Content-Type", "application/json"), ("Transfer-Encoding", "chunked")],
             f"{len(short_200_body):x}\r\n{short_200_body}XX0\r\n\r\n", oci.RegistryTransportError),
            ("200 truncated chunked trailer", 200,
             [("Content-Type", "application/json"), ("Transfer-Encoding", "chunked")],
             f"{len(short_200_body):x}\r\n{short_200_body}\r\n0\r\nTrailer: foo\r\n", oci.RegistryTransportError),
            ("200 invalid chunked trailer syntax", 200,
             [("Content-Type", "application/json"), ("Transfer-Encoding", "chunked")],
             f"{len(short_200_body):x}\r\n{short_200_body}\r\n0\r\nnot-a-header\r\n\r\n", oci.RegistryTransportError),
        ):
            with self.subTest(label=label):
                h, st = self._bearer_handler(
                    lambda path, hdrs, s=status, rh=headers, b=body: (s, rh, b)
                )
                b = self._start_server(h)
                st["base"] = b
                with self.assertRaises(exc_type):
                    self._registry(b).list_tags()

        # Final bootstrap /tags/list returning short Content-Length 200 with staged tag must reject before oras tag.
        calls = {"n": 0}
        staged_body = json.dumps({"name": self.REPO_PATH, "tags": ["stage-101-1-channel"]})

        def final_short(path, headers):
            calls["n"] += 1
            if calls["n"] <= 2:
                return 404, [("Content-Type", "application/json")], short_404_body
            return 200, [
                ("Content-Type", "application/json"),
                ("Content-Length", str(len(staged_body) + 100)),
            ], staged_body

        h, st = self._bearer_handler(final_short)
        b = self._start_server(h)
        st["base"] = b
        reg = self._registry(b)
        head_404_trace = (
            f'--> Request #2\n> Request URL: "https://ghcr.io/v2/{self.REPO_PATH}/manifests/current"\n'
            f'> Request method: "HEAD"\n<-- Response #2\n< Response Status: "404 Not Found"\n'
            f'Error response from registry: failed to resolve digest: {reg.repo}:current: not found\n'
        )
        staged = "sha256:" + "3" * 64
        switched = []

        def fake_run(*args, **kwargs):
            if args[0] == "resolve":
                raise subprocess.CalledProcessError(1, ["oras", *args], stderr=head_404_trace.encode())
            if args[0] == "push":
                return json.dumps({"digest": staged if args[1].endswith("-channel") else D2}).encode()
            switched.append(args)
            raise AssertionError(f"unexpected tag switch: {args}")

        reg.run = fake_run
        reg.snapshot = mock.Mock()
        plan = dict(action="bootstrap", number=10, epoch=1,
                    artifacts={p: i for i, p in enumerate(policy.PRESET_SPECS, 1)})
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.dict(os.environ, GITHUB_RUN_ID="101", GITHUB_RUN_ATTEMPT="1", GITHUB_STEP_SUMMARY=""), \
                mock.patch.object(writer, "summary"), \
                mock.patch.object(writer, "require_adopted_windows"), \
                mock.patch.object(writer, "download", side_effect=lambda d, p, *a: entry(p, 10)):
            root = Path(tmp)
            reg.channel = lambda digest: oci.load(root / oci.CHANNEL)
            with self.assertRaisesRegex(oci.RegistryTransportError, "incomplete HTTP response"):
                writer.publish(reg, BOOTSTRAP_CONFIG, plan, root, lambda: None)
            self.assertEqual(calls["n"], 3)
            self.assertEqual(switched, [])

        # Direct _http_get IncompleteRead on both 200 and HTTPError 404 converts to RegistryTransportError.
        for kind in ("200", "404"):
            with self.subTest(incomplete_read=kind):
                hdrs = email.message.Message()
                hdrs["Content-Type"] = "application/json"

                class _BadStream:
                    status = 200
                    headers = hdrs

                    def __enter__(self):
                        return self

                    def __exit__(self, *exc):
                        return False

                    def read(self, n=-1):
                        raise http.client.IncompleteRead(b'{"name":', 50)

                    def close(self):
                        return None

                opener = mock.Mock()
                if kind == "200":
                    opener.open.return_value = _BadStream()
                else:
                    err = urllib.error.HTTPError("https://ghcr.io/v2/x/tags/list", 404, "Not Found", hdrs, _BadStream())
                    opener.open.side_effect = err
                with self.assertRaises(oci.RegistryTransportError):
                    oci._http_get(opener, "https://ghcr.io/v2/x/tags/list", {})

    def test_rejects_404_with_link_header_zero_writes(self):
        # Any Link header on an authenticated 404 NAME_UNKNOWN contradicts repository absence.
        body_404 = json.dumps({"errors": [{"code": "NAME_UNKNOWN"}]})
        head_404_trace = (
            f'--> Request #2\n> Request URL: "https://ghcr.io/v2/{self.REPO_PATH}/manifests/current"\n'
            f'> Request method: "HEAD"\n<-- Response #2\n< Response Status: "404 Not Found"\n'
            f'Error response from registry: failed to resolve digest: ghcr.io/{self.REPO_PATH}:current: not found\n'
        )
        plan = dict(action="bootstrap", number=10, epoch=1,
                    artifacts={p: i for i, p in enumerate(policy.PRESET_SPECS, 1)})
        for label, link_value in (
            ("next-link", f'</v2/{self.REPO_PATH}/tags/list?page=2>; rel="next"'),
            ("relative-next-link", '<?page=2>; rel="next"'),
            ("prev-link", '<?page=1>; rel="prev"'),
            ("empty-link", ""),
        ):
            with self.subTest(label=label):
                handler, state = self._bearer_handler(
                    lambda path, hdrs, lv=link_value: (
                        404, [("Content-Type", "application/json"), ("Link", lv)], body_404
                    )
                )
                base = self._start_server(handler)
                state["base"] = base
                reg = self._registry(base)
                with self.assertRaisesRegex(ValueError, "contradictory Link header on 404"):
                    reg.list_tags()

                writes = []

                def fake_run(*args, **kwargs):
                    if args[0] == "resolve":
                        raise subprocess.CalledProcessError(1, ["oras", *args], stderr=head_404_trace.encode())
                    writes.append(args)
                    raise AssertionError(f"unexpected write: {args}")

                reg.run = fake_run
                with tempfile.TemporaryDirectory() as tmp, \
                        mock.patch.dict(os.environ, GITHUB_RUN_ID="101", GITHUB_RUN_ATTEMPT="1", GITHUB_STEP_SUMMARY=""), \
                        mock.patch.object(writer, "download") as download:
                    with self.assertRaisesRegex(ValueError, "contradictory Link header on 404"):
                        writer.publish(reg, BOOTSTRAP_CONFIG, plan, Path(tmp), lambda: None)
                    download.assert_not_called()
                    self.assertEqual(writes, [])

    def test_strict_chunked_decoding_valid_and_truncated_terminators(self):
        body_200 = json.dumps({"name": self.REPO_PATH, "tags": ["t1", "t2"]})
        body_200_empty = json.dumps({"name": self.REPO_PATH, "tags": []})
        body_404 = json.dumps({"errors": [{"code": "NAME_UNKNOWN"}]})
        split_at = len(body_200) // 2
        part1, part2 = body_200[:split_at], body_200[split_at:]

        # Valid chunked responses (single-chunk, multi-chunk, chunk-ext, with & without trailers) pass.
        valid_cases = [
            ("200-no-trailers", 200, f"{len(body_200):x}\r\n{body_200}\r\n0\r\n\r\n", ["t1", "t2"]),
            ("200-with-trailers", 200,
             f"{len(part1):x};ext=1\r\n{part1}\r\n{len(part2):x}\r\n{part2}\r\n0\r\nTrailer: foo\r\nX-Tag: ok\r\n\r\n",
             ["t1", "t2"]),
            ("404-no-trailers", 404, f"{len(body_404):x}\r\n{body_404}\r\n0\r\n\r\n", []),
            ("404-with-trailers", 404, f"{len(body_404):x}\r\n{body_404}\r\n0\r\nTrailer: foo\r\n\r\n", []),
        ]
        for label, status, wire, expected in valid_cases:
            with self.subTest(valid=label):
                h, st = self._bearer_handler(
                    lambda path, hdrs, s=status, w=wire: (
                        s, [("Content-Type", "application/json"), ("Transfer-Encoding", "chunked")], w
                    )
                )
                b = self._start_server(h)
                st["base"] = b
                self.assertEqual(self._registry(b).list_tags(), expected)

        head_404_trace = (
            f'--> Request #2\n> Request URL: "https://ghcr.io/v2/{self.REPO_PATH}/manifests/current"\n'
            f'> Request method: "HEAD"\n<-- Response #2\n< Response Status: "404 Not Found"\n'
            f'Error response from registry: failed to resolve digest: ghcr.io/{self.REPO_PATH}:current: not found\n'
        )
        plan = dict(action="bootstrap", number=10, epoch=1,
                    artifacts={p: i for i, p in enumerate(policy.PRESET_SPECS, 1)})

        # Removing 1, 2, 3, or 4 bytes from terminal "0\r\n\r\n" must raise RegistryTransportError
        # on HTTP 200 (initial & final bootstrap) and HTTP 404, with zero writes / zero tag switch.
        for trim in (1, 2, 3, 4):
            tail = "0\r\n\r\n"[:-trim]
            for status, payload in ((200, body_200_empty), (404, body_404)):
                wire = f"{len(payload):x}\r\n{payload}\r\n{tail}"
                with self.subTest(initial_bootstrap_status=status, trim=trim):
                    h, st = self._bearer_handler(
                        lambda path, hdrs, s=status, w=wire: (
                            s, [("Content-Type", "application/json"), ("Transfer-Encoding", "chunked")], w
                        )
                    )
                    b = self._start_server(h)
                    st["base"] = b
                    reg = self._registry(b)
                    with self.assertRaisesRegex(oci.RegistryTransportError, "truncated chunked"):
                        reg.list_tags()

                    writes = []

                    def fake_run(*args, **kwargs):
                        if args[0] == "resolve":
                            raise subprocess.CalledProcessError(1, ["oras", *args], stderr=head_404_trace.encode())
                        writes.append(args)
                        raise AssertionError(f"unexpected write: {args}")

                    reg.run = fake_run
                    with tempfile.TemporaryDirectory() as tmp, \
                            mock.patch.dict(os.environ, GITHUB_RUN_ID="101", GITHUB_RUN_ATTEMPT="1", GITHUB_STEP_SUMMARY=""), \
                            mock.patch.object(writer, "download") as download:
                        with self.assertRaisesRegex(oci.RegistryTransportError, "truncated chunked"):
                            writer.publish(reg, BOOTSTRAP_CONFIG, plan, Path(tmp), lambda: None)
                        download.assert_not_called()
                        self.assertEqual(writes, [])

            # Final bootstrap /tags/list returning truncated chunked HTTP 200 -> zero tag switch.
            with self.subTest(final_bootstrap_trim=trim):
                calls = {"n": 0}
                staged_body = json.dumps({"name": self.REPO_PATH, "tags": ["stage-101-1-channel"]})
                wire_final = f"{len(staged_body):x}\r\n{staged_body}\r\n{tail}"

                def final_truncated(path, hdrs, wf=wire_final):
                    calls["n"] += 1
                    if calls["n"] <= 2:
                        return 404, [("Content-Type", "application/json")], body_404
                    return 200, [("Content-Type", "application/json"), ("Transfer-Encoding", "chunked")], wf

                h, st = self._bearer_handler(final_truncated)
                b = self._start_server(h)
                st["base"] = b
                reg = self._registry(b)
                staged = "sha256:" + "3" * 64
                switched = []

                def fake_run_final(*args, **kwargs):
                    if args[0] == "resolve":
                        raise subprocess.CalledProcessError(1, ["oras", *args], stderr=head_404_trace.encode())
                    if args[0] == "push":
                        return json.dumps({"digest": staged if args[1].endswith("-channel") else D2}).encode()
                    switched.append(args)
                    raise AssertionError(f"unexpected tag switch: {args}")

                reg.run = fake_run_final
                reg.snapshot = mock.Mock()
                with tempfile.TemporaryDirectory() as tmp, \
                        mock.patch.dict(os.environ, GITHUB_RUN_ID="101", GITHUB_RUN_ATTEMPT="1", GITHUB_STEP_SUMMARY=""), \
                        mock.patch.object(writer, "summary"), \
                        mock.patch.object(writer, "require_adopted_windows"), \
                        mock.patch.object(writer, "download", side_effect=lambda d, p, *a: entry(p, 10)):
                    root = Path(tmp)
                    reg.channel = lambda digest: oci.load(root / oci.CHANNEL)
                    with self.assertRaisesRegex(oci.RegistryTransportError, "truncated chunked"):
                        writer.publish(reg, BOOTSTRAP_CONFIG, plan, root, lambda: None)
                    self.assertEqual(calls["n"], 3)
                    self.assertEqual(switched, [])

        # Empty Transfer-Encoding + Content-Length during bootstrap -> RegistryTransportError, zero writes.
        h_te, st_te = self._bearer_handler(
            lambda path, hdrs: (
                200,
                [("Content-Type", "application/json"), ("Transfer-Encoding", ""),
                 ("Content-Length", str(len(body_200_empty)))],
                body_200_empty,
            )
        )
        b_te = self._start_server(h_te)
        st_te["base"] = b_te
        reg_te = self._registry(b_te)
        writes_te = []

        def fake_run_te(*args, **kwargs):
            if args[0] == "resolve":
                raise subprocess.CalledProcessError(1, ["oras", *args], stderr=head_404_trace.encode())
            writes_te.append(args)
            raise AssertionError(f"unexpected write: {args}")

        reg_te.run = fake_run_te
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.dict(os.environ, GITHUB_RUN_ID="101", GITHUB_RUN_ATTEMPT="1", GITHUB_STEP_SUMMARY=""), \
                mock.patch.object(writer, "download") as download:
            with self.assertRaisesRegex(oci.RegistryTransportError, "conflicting Transfer-Encoding and Content-Length"):
                writer.publish(reg_te, BOOTSTRAP_CONFIG, plan, Path(tmp), lambda: None)
            download.assert_not_called()
            self.assertEqual(writes_te, [])

    def test_strict_chunk_ext_link_trailer_and_oversized_content_length_digits(self):
        body_200 = json.dumps({"name": self.REPO_PATH, "tags": ["t1", "t2"]})
        body_404 = json.dumps({"errors": [{"code": "NAME_UNKNOWN"}]})
        head_404_trace = (
            f'--> Request #2\n> Request URL: "https://ghcr.io/v2/{self.REPO_PATH}/manifests/current"\n'
            f'> Request method: "HEAD"\n<-- Response #2\n< Response Status: "404 Not Found"\n'
            f'Error response from registry: failed to resolve digest: ghcr.io/{self.REPO_PATH}:current: not found\n'
        )
        plan = dict(action="bootstrap", number=10, epoch=1,
                    artifacts={p: i for i, p in enumerate(policy.PRESET_SPECS, 1)})

        # Direct unit checks of RFC 9112 §7.1.1 chunk-ext syntax on 5-byte chunks.
        for valid_line in (
            b"5;flag",
            b"5;ext=val",
            b'5 ; ext = "a \\"b\\";c"',
            b'5 ; ext = "a \\"quoted\\";b"',
            b'5;flag;k="v";empty=""',
        ):
            with self.subTest(valid_chunk_ext=valid_line):
                raw = io.BytesIO(valid_line + b"\r\nhello\r\n0\r\n\r\n")
                self.assertEqual(oci._read_chunked_strict(raw, 1024), b"hello")

        malformed_exts = (
            ("bare-semicolon", ";"),
            ("missing-name", ";=v"),
            ("missing-value", ";ext="),
            ("unclosed-quote", ';ext="unclosed'),
            ("escaped-closing-quote", ';ext="bad\\"'),
            ("unclosed-after-backslash-pair", ';ext="a\\\\'),
            ("space-in-name", ";a b=1"),
            ("trailing-garbage", ';ext="ok"junk'),
            ("trailing-whitespace", ';ext="ok" '),
            ("del-in-quoted-pair", ';ext="\\\x7f"'),
        )
        for label, ext in malformed_exts:
            with self.subTest(direct_malformed=label):
                raw = io.BytesIO(f"5{ext}\r\nhello\r\n0\r\n\r\n".encode("latin-1"))
                with self.assertRaisesRegex(oci.RegistryTransportError, "malformed chunk extension"):
                    oci._read_chunked_strict(raw, 1024)

        # Valid chunk extensions over HTTPS pass cleanly.
        for label, ext in (
            ("flag", ";flag"),
            ("spaced-quoted", ' ; ext = "a \\"b\\";c"'),
            ("token-val", ";ext=val"),
        ):
            with self.subTest(https_valid_ext=label):
                wire = f"{len(body_200):x}{ext}\r\n{body_200}\r\n0;done=\"ok\"\r\n\r\n"
                h, st = self._bearer_handler(
                    lambda path, hdrs, w=wire: (
                        200, [("Content-Type", "application/json"), ("Transfer-Encoding", "chunked")], w
                    )
                )
                b = self._start_server(h)
                st["base"] = b
                self.assertEqual(self._registry(b).list_tags(), ["t1", "t2"])

        # Malformed chunk extensions over HTTPS fail closed with RegistryTransportError and zero writes.
        for label, ext in malformed_exts:
            if "\x7f" in ext:
                continue
            with self.subTest(https_malformed_ext=label):
                wire = f"{len(body_404):x}{ext}\r\n{body_404}\r\n0\r\n\r\n"
                h, st = self._bearer_handler(
                    lambda path, hdrs, w=wire: (
                        404, [("Content-Type", "application/json"), ("Transfer-Encoding", "chunked")], w
                    )
                )
                b = self._start_server(h)
                st["base"] = b
                reg = self._registry(b)
                with self.assertRaisesRegex(oci.RegistryTransportError, "malformed chunk extension"):
                    reg.list_tags()

                writes = []

                def fake_run(*args, **kwargs):
                    if args[0] == "resolve":
                        raise subprocess.CalledProcessError(1, ["oras", *args], stderr=head_404_trace.encode())
                    writes.append(args)
                    raise AssertionError(f"unexpected write: {args}")

                reg.run = fake_run
                with tempfile.TemporaryDirectory() as tmp, \
                        mock.patch.dict(os.environ, GITHUB_RUN_ID="101", GITHUB_RUN_ATTEMPT="1", GITHUB_STEP_SUMMARY=""), \
                        mock.patch.object(writer, "download") as download:
                    with self.assertRaisesRegex(oci.RegistryTransportError, "malformed chunk extension"):
                        writer.publish(reg, BOOTSTRAP_CONFIG, plan, Path(tmp), lambda: None)
                    download.assert_not_called()
                    self.assertEqual(writes, [])

        # Link trailer on chunked 404 or 200 must raise RegistryTransportError (case-insensitive).
        for status, payload, trailer in (
            (404, body_404, f'Link: </v2/{self.REPO_PATH}/tags/list?page=2>; rel="next"'),
            (404, body_404, f'link: </v2/{self.REPO_PATH}/tags/list?page=2>; rel="next"'),
            (200, body_200, f'LINK: </v2/{self.REPO_PATH}/tags/list?last=t2>; rel="next"'),
        ):
            with self.subTest(link_trailer_status=status, trailer=trailer):
                wire = f"{len(payload):x}\r\n{payload}\r\n0\r\n{trailer}\r\n\r\n"
                h, st = self._bearer_handler(
                    lambda path, hdrs, s=status, w=wire: (
                        s, [("Content-Type", "application/json"), ("Transfer-Encoding", "chunked")], w
                    )
                )
                b = self._start_server(h)
                st["base"] = b
                with self.assertRaisesRegex(oci.RegistryTransportError, "unexpected Link trailer"):
                    self._registry(b).list_tags()

        # 4,301-digit Content-Length exceeds Python's int() limit inside opener.open():
        # must normalize to RegistryTransportError, classify as unavailable (not corrupt), with zero writes.
        huge_cl = "9" * 4301
        for status, payload in ((200, body_200), (404, body_404)):
            with self.subTest(huge_content_length_status=status):
                h, st = self._bearer_handler(
                    lambda path, hdrs, s=status, p=payload: (
                        s, [("Content-Type", "application/json"), ("Content-Length", huge_cl)], p
                    )
                )
                b = self._start_server(h)
                st["base"] = b
                reg = self._registry(b)
                with self.assertRaisesRegex(oci.RegistryTransportError, "invalid (HTTP response|Content-Length header)"):
                    reg.list_tags()

                writes = []

                def fake_run_cl(*args, **kwargs):
                    if args[0] == "resolve":
                        raise subprocess.CalledProcessError(1, ["oras", *args], stderr=head_404_trace.encode())
                    writes.append(args)
                    raise AssertionError(f"unexpected write: {args}")

                reg.run = fake_run_cl
                with redirect_stdout(io.StringIO()):
                    self.assertEqual(
                        oci.resolve_channel(reg),
                        dict(channel_json={}, channel_status="unavailable", channel_run_number=0),
                    )
                with tempfile.TemporaryDirectory() as tmp, \
                        mock.patch.dict(os.environ, GITHUB_RUN_ID="101", GITHUB_RUN_ATTEMPT="1", GITHUB_STEP_SUMMARY=""), \
                        mock.patch.object(writer, "download") as download:
                    with self.assertRaisesRegex(oci.RegistryTransportError, "invalid (HTTP response|Content-Length header)"):
                        writer.publish(reg, BOOTSTRAP_CONFIG, plan, Path(tmp), lambda: None)
                    download.assert_not_called()
                    self.assertEqual(writes, [])

    def test_bootstrap_zero_writes_on_http_200_denied(self):
        # End-to-end reproducer: HEAD manifests/current returns 404 AND GET /tags/list returns
        # HTTP 200 {"errors":[{"code":"DENIED"}]}. Bootstrap must fail closed with zero oras pushes.
        handler, state = self._bearer_handler(
            lambda path, headers: (
                200, [("Content-Type", "application/json")],
                json.dumps({"errors": [{"code": "DENIED", "message": "denied"}]}),
            )
        )
        base = self._start_server(handler)
        state["base"] = base
        reg = self._registry(base)
        head_404_trace = (
            f'--> Request #2\n> Request URL: "https://ghcr.io/v2/{self.REPO_PATH}/manifests/current"\n'
            f'> Request method: "HEAD"\n<-- Response #2\n< Response Status: "404 Not Found"\n'
            f'Error response from registry: failed to resolve digest: {reg.repo}:current: not found\n'
        )
        pushes = []

        def fake_run(*args, **kwargs):
            if args[0] == "resolve":
                raise subprocess.CalledProcessError(1, ["oras", *args], stderr=head_404_trace.encode())
            pushes.append(args)
            raise AssertionError(f"unexpected write call: {args}")

        reg.run = fake_run
        plan = dict(action="bootstrap", number=10, epoch=1,
                    artifacts={p: i for i, p in enumerate(policy.PRESET_SPECS, 1)})
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.dict(os.environ, GITHUB_RUN_ID="101", GITHUB_RUN_ATTEMPT="1", GITHUB_STEP_SUMMARY=""), \
                mock.patch.object(writer, "download") as download:
            with self.assertRaisesRegex(ValueError, "errors in HTTP 200"):
                writer.publish(reg, BOOTSTRAP_CONFIG, plan, Path(tmp), lambda: None)
            download.assert_not_called()
            self.assertEqual(pushes, [])

    def test_bootstrap_final_list_tags_rejects_errors_alongside_staged_tag(self):
        # Even if initial absence check passes (404 NAME_UNKNOWN), a final /tags/list returning
        # HTTP 200 with both the staged tag AND "errors" must fail closed before `oras tag`.
        phase = {"step": 0}

        def respond(path, headers):
            phase["step"] += 1
            if phase["step"] <= 2:
                return 404, [("Content-Type", "application/json")], json.dumps({"errors": [{"code": "NAME_UNKNOWN"}]})
            return 200, [("Content-Type", "application/json")], json.dumps({
                "name": self.REPO_PATH,
                "tags": ["stage-101-1-channel"],
                "errors": [{"code": "DENIED", "message": "denied"}],
            })

        handler, state = self._bearer_handler(respond)
        base = self._start_server(handler)
        state["base"] = base
        reg = self._registry(base)
        head_404_trace = (
            f'--> Request #2\n> Request URL: "https://ghcr.io/v2/{self.REPO_PATH}/manifests/current"\n'
            f'> Request method: "HEAD"\n<-- Response #2\n< Response Status: "404 Not Found"\n'
            f'Error response from registry: failed to resolve digest: {reg.repo}:current: not found\n'
        )
        staged = "sha256:" + "3" * 64
        switched = []

        def fake_run(*args, **kwargs):
            if args[0] == "resolve":
                raise subprocess.CalledProcessError(1, ["oras", *args], stderr=head_404_trace.encode())
            if args[0] == "push":
                return json.dumps({"digest": staged if args[1].endswith("-channel") else D2}).encode()
            switched.append(args)
            raise AssertionError(f"unexpected tag switch: {args}")

        reg.run = fake_run
        reg.snapshot = mock.Mock()
        plan = dict(action="bootstrap", number=10, epoch=1,
                    artifacts={p: i for i, p in enumerate(policy.PRESET_SPECS, 1)})
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.dict(os.environ, GITHUB_RUN_ID="101", GITHUB_RUN_ATTEMPT="1", GITHUB_STEP_SUMMARY=""), \
                mock.patch.object(writer, "summary"), \
                mock.patch.object(writer, "require_adopted_windows"), \
                mock.patch.object(writer, "download", side_effect=lambda d, p, *a: entry(p, 10)):
            root = Path(tmp)
            reg.channel = lambda digest: oci.load(root / oci.CHANNEL)
            with self.assertRaisesRegex(ValueError, "errors in HTTP 200"):
                writer.publish(reg, BOOTSTRAP_CONFIG, plan, root, lambda: None)
            self.assertEqual(switched, [])

    def test_list_tags_honors_https_proxy_env(self):
        # Verify urllib.request ProxyHandler honors HTTPS_PROXY by routing through a local HTTP proxy.
        seen_connect = []

        class ProxyHandler(http.server.BaseHTTPRequestHandler):
            def do_CONNECT(self):
                seen_connect.append(self.path)
                self.send_error(502, "proxy reached")

            def log_message(self, format, *args):
                return

        proxy = http.server.ThreadingHTTPServer(("127.0.0.1", 0), ProxyHandler)
        thread = threading.Thread(target=proxy.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()

        def cleanup():
            proxy.shutdown()
            proxy.server_close()
            thread.join(timeout=5)

        self.addCleanup(cleanup)
        proxy_url = f"http://127.0.0.1:{proxy.server_address[1]}"
        with mock.patch.dict(
            os.environ,
            ORAS_CONFIG=str(self.oras_config),
            HTTPS_PROXY=proxy_url,
            https_proxy=proxy_url,
            NO_PROXY="",
            no_proxy="",
        ):
            reg = oci.Registry(CONFIG)
            with self.assertRaises(oci.RegistryTransportError):
                reg.list_tags(timeout=5)
        self.assertEqual(seen_connect, ["ghcr.io:443"])


class FetchNewerCandidateFallback(unittest.TestCase):
    def _make_candidate_zip(
        self, tmp: Path, preset: str, run_id: int, run_number: int, sha: str, cpp_hash: str, *, compat=None
    ) -> bytes:
        cache = tmp / f"cache-{preset}-{run_number}"
        (cache / "0" / "a").mkdir(parents=True)
        (cache / "0" / "a" / ("b" * 30 + "R")).write_bytes(b"\xcc\xac" + f"obj-{run_number}".encode())
        zst = tmp / f"cand-{preset}-{run_number}.tar.zst"
        info = archive.pack_archive(cache, zst, policy.PRESET_SPECS[preset][0], objects_only=True)
        meta = oci.validate_entry(
            preset,
            dict(
                **info,
                compat=compat if compat is not None else identity(preset),
                cpp_hash=cpp_hash,
                source_sha=sha,
                source_run_id=run_id,
                source_run_number=run_number,
                run_attempt=1,
                publish_epoch=1,
            ),
            staged=False,
        )
        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as zf:
            zf.writestr("metadata.json", oci.encode(meta))
            zf.write(zst, oci.ARCHIVE)
        return buf.getvalue()

    def _run_row(
        self, run_id: int, number: int, sha: str, *, conclusion="success", attempt=1, branch="main",
        updated_at="2026-12-31T00:10:00Z",
    ):
        return dict(
            id=run_id,
            run_number=number,
            workflow_id=42,
            path=writer.WORKFLOW,
            event="push",
            head_branch=branch,
            head_sha=sha,
            head_repository={"id": 99, "full_name": oci.REPO},
            status="completed",
            conclusion=conclusion,
            run_attempt=attempt,
            updated_at=updated_at,
        )

    def test_noop_when_channel_is_already_current(self):
        old_channel = {LINUX: entry(LINUX, number=10)}
        calls = []

        def fake_api(endpoint, *, output=subprocess.PIPE):
            calls.append(endpoint)
            if endpoint == "workflows/ci.yml":
                return {"id": 42, "path": writer.WORKFLOW}
            if endpoint.startswith("workflows/42/runs?branch=main&event=push&status=success&per_page=10"):
                return {"workflow_runs": [self._run_row(110, 10, SHA)]}
            raise AssertionError(f"unexpected extra API call: {endpoint}")

        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(writer, "api", side_effect=fake_api):
            res = writer.fetch_newer_candidates(
                CONFIG, {LINUX}, old_channel, "ok", [LINUX], [], Path(tmp), channel_run_number=10
            )
        self.assertEqual(res["channel_json"], old_channel)
        self.assertEqual(res["ready"], [LINUX])
        self.assertEqual(len(calls), 2)

    def test_rollback_high_water_and_kill_switch_prevent_resurrection(self):
        # Emergency rollback leaves preset at run 10 while channel source_run_number stays at 11.
        rolled_back_channel = {LINUX: entry(LINUX, number=10)}
        calls = []

        def fake_api(endpoint, *, output=subprocess.PIPE):
            calls.append(endpoint)
            if endpoint == "workflows/ci.yml":
                return {"id": 42, "path": writer.WORKFLOW}
            if endpoint.startswith("workflows/42/runs?branch=main&event=push&status=success&per_page=10"):
                return {"workflow_runs": [self._run_row(111, 11, "b" * 40), self._run_row(110, 10, SHA)]}
            raise AssertionError(f"rolled-back run 11 must not be fetched: {endpoint}")

        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(writer, "api", side_effect=fake_api):
            res = writer.fetch_newer_candidates(
                CONFIG, {LINUX}, rolled_back_channel, "ok", [LINUX], [], Path(tmp), channel_run_number=11
            )
        self.assertEqual(res["channel_json"], rolled_back_channel)
        self.assertEqual(len(calls), 2)

        # publish_enabled=False kill-switch disables candidate overlay with zero API calls.
        disabled_cfg = dict(CONFIG, publish_enabled=False)
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(writer, "api") as api_mock:
            res2 = writer.fetch_newer_candidates(
                disabled_cfg, {LINUX}, rolled_back_channel, "ok", [LINUX], [], Path(tmp), channel_run_number=10
            )
        self.assertEqual(res2["channel_json"], rolled_back_channel)
        api_mock.assert_not_called()

    def test_overlays_verified_newer_main_candidate_and_avoids_duplicate_upload(self):
        old_channel = {LINUX: entry(LINUX, number=10)}
        new_sha = "b" * 40
        new_cpp = "4" * 16
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            relay = root / "relay"
            (relay / LINUX).mkdir(parents=True)
            (relay / LINUX / oci.ARCHIVE).write_bytes(b"stale-old-archive")
            cand_zip = self._make_candidate_zip(root, LINUX, 111, 11, new_sha, new_cpp)

            def fake_api(endpoint, *, output=subprocess.PIPE):
                if endpoint == "workflows/ci.yml":
                    return {"id": 42, "path": writer.WORKFLOW}
                if endpoint.startswith("workflows/42/runs?branch=main&event=push&status=success&per_page=10"):
                    return {
                        "workflow_runs": [
                            self._run_row(112, 12, "c" * 40, conclusion="failure"),
                            self._run_row(111, 11, new_sha, updated_at="not-a-timestamp"),
                            self._run_row(110, 10, SHA),
                        ]
                    }
                if endpoint.startswith("runs/111/attempts/1/jobs"):
                    return {
                        "total_count": 2,
                        "jobs": [
                            {"id": 1, "name": "all checks", "conclusion": "success", "run_id": 111, "head_sha": new_sha, "run_attempt": 1},
                            {"id": 2, "name": "linux (linux-clang-tsan)", "conclusion": "success", "run_id": 111, "head_sha": new_sha, "run_attempt": 1},
                        ],
                    }
                if endpoint.startswith("runs/111/artifacts"):
                    return {
                        "total_count": 1,
                        "artifacts": [
                            {
                                "id": 777,
                                "name": f"ccache-candidate-{LINUX}",
                                "expired": False,
                                "size_in_bytes": len(cand_zip),
                                "workflow_run": {"id": 111, "head_sha": new_sha, "head_branch": "main", "head_repository_id": 99},
                            }
                        ],
                    }
                if endpoint == "artifacts/777/zip":
                    output.write(cand_zip)
                    output.seek(0)
                    return None
                raise AssertionError(f"unexpected endpoint: {endpoint}")

            with mock.patch.object(writer, "api", side_effect=fake_api), \
                    mock.patch.object(writer, "git", return_value=new_sha):
                res = writer.fetch_newer_candidates(
                    CONFIG, {LINUX}, old_channel, "ok", [LINUX], [], relay, channel_run_number=10
                )
            self.assertEqual(res["channel_status"], "ok")
            self.assertEqual(res["ready"], [LINUX])
            self.assertEqual(res["rejected"], [])
            upgraded = res["channel_json"][LINUX]
            self.assertEqual(upgraded["source_run_number"], 11)
            self.assertEqual(upgraded["source_run_id"], 111)
            self.assertEqual(upgraded["cpp_hash"], new_cpp)
            # Malformed updated_at was normalized and validated as a real staged entry.
            oci.validate_entry(LINUX, upgraded, staged=True)
            # Verify overlaid archive is valid and matches upgraded entry SHA-256.
            archive.verify_archive(
                relay / LINUX / oci.ARCHIVE, upgraded["archive_sha256"], policy.PRESET_SPECS[LINUX][0], objects_only=True
            )
            # Downstream decide_upload sees matching cpp_hash & 0 misses -> skips redundant upload.
            self.assertFalse(
                oci.decide_upload(
                    identity=identity(LINUX),
                    ref=oci.MAIN,
                    ctest_filter="",
                    current_cpp_hash=new_cpp,
                    status="ok",
                    entry=upgraded,
                    cacheable=700,
                    misses=0,
                    measured_zstd_bytes=upgraded["size_bytes"],
                )
            )

    def test_partial_relay_write_failure_keeps_disk_and_metadata_synchronized(self):
        preset_a = "linux-clang-asan"
        preset_b = "linux-gcc-debug"
        old_channel = {preset_a: entry(preset_a, number=10), preset_b: entry(preset_b, number=10)}
        new_sha = "b" * 40
        new_cpp = "5" * 16
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            relay = root / "relay"
            for p in (preset_a, preset_b):
                (relay / p).mkdir(parents=True)
                (relay / p / oci.ARCHIVE).write_bytes(f"old-{p}".encode())
            zip_a = self._make_candidate_zip(root, preset_a, 111, 11, new_sha, new_cpp)
            zip_b = self._make_candidate_zip(root, preset_b, 111, 11, new_sha, new_cpp)

            def fake_api(endpoint, *, output=subprocess.PIPE):
                if endpoint == "workflows/ci.yml":
                    return {"id": 42, "path": writer.WORKFLOW}
                if endpoint.startswith("workflows/42/runs?"):
                    return {"workflow_runs": [self._run_row(111, 11, new_sha)]}
                if endpoint.startswith("runs/111/attempts/1/jobs"):
                    return {
                        "total_count": 2,
                        "jobs": [
                            {"id": 1, "name": "all checks", "conclusion": "success", "run_id": 111, "head_sha": new_sha, "run_attempt": 1},
                            {"id": 2, "name": "linux (linux-clang-tsan)", "conclusion": "success", "run_id": 111, "head_sha": new_sha, "run_attempt": 1},
                        ],
                    }
                if endpoint.startswith("runs/111/artifacts"):
                    return {
                        "total_count": 2,
                        "artifacts": [
                            {
                                "id": 701, "name": f"ccache-candidate-{preset_a}", "expired": False,
                                "size_in_bytes": len(zip_a),
                                "workflow_run": {"id": 111, "head_sha": new_sha, "head_branch": "main", "head_repository_id": 99},
                            },
                            {
                                "id": 702, "name": f"ccache-candidate-{preset_b}", "expired": False,
                                "size_in_bytes": len(zip_b),
                                "workflow_run": {"id": 111, "head_sha": new_sha, "head_branch": "main", "head_repository_id": 99},
                            },
                        ],
                    }
                if endpoint == "artifacts/701/zip":
                    output.write(zip_a)
                    output.seek(0)
                    return None
                if endpoint == "artifacts/702/zip":
                    output.write(zip_b)
                    output.seek(0)
                    return None
                raise AssertionError(f"unexpected endpoint: {endpoint}")

            real_replace = writer._replace_relay_archive

            def flaky_replace(src, rel_root, preset):
                if preset == preset_b:
                    raise OSError("ENOSPC")
                real_replace(src, rel_root, preset)

            with mock.patch.object(writer, "api", side_effect=fake_api), \
                    mock.patch.object(writer, "git", return_value=new_sha), \
                    mock.patch.object(writer, "_replace_relay_archive", side_effect=flaky_replace):
                res = writer.fetch_newer_candidates(
                    CONFIG, {preset_a, preset_b}, old_channel, "ok", [preset_a, preset_b], [], relay, channel_run_number=10
                )
            # preset_a succeeded on disk -> metadata MUST reflect run 11 and match disk SHA.
            self.assertEqual(res["channel_json"][preset_a]["source_run_number"], 11)
            archive.verify_archive(
                relay / preset_a / oci.ARCHIVE,
                res["channel_json"][preset_a]["archive_sha256"],
                policy.PRESET_SPECS[preset_a][0],
                objects_only=True,
            )
            # preset_b failed before disk replacement -> metadata AND disk MUST remain at run 10.
            self.assertEqual(res["channel_json"][preset_b], old_channel[preset_b])
            self.assertEqual((relay / preset_b / oci.ARCHIVE).read_bytes(), f"old-{preset_b}".encode())

    def test_rejects_unadopted_windows_candidate_and_non_ancestor_commit(self):
        old_win = {WINDOWS: entry(WINDOWS, number=10)}
        new_sha = "b" * 40
        main_tip = "d" * 40
        new_cpp = "6" * 16
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            relay = root / "relay"
            (relay / WINDOWS).mkdir(parents=True)
            (relay / WINDOWS / oci.ARCHIVE).write_bytes(b"compatible-ghcr-win")
            unadopted_compat = dict(identity(WINDOWS), msys2_env_id_or_pkg_hash="9" * 16)
            cand_zip = self._make_candidate_zip(
                root, WINDOWS, 111, 11, new_sha, new_cpp, compat=unadopted_compat
            )

            def fake_api(endpoint, *, output=subprocess.PIPE):
                if endpoint == "workflows/ci.yml":
                    return {"id": 42, "path": writer.WORKFLOW}
                if endpoint.startswith("workflows/42/runs?"):
                    return {"workflow_runs": [self._run_row(111, 11, new_sha)]}
                if endpoint.startswith("runs/111/attempts/1/jobs"):
                    return {
                        "total_count": 2,
                        "jobs": [
                            {"id": 1, "name": "all checks", "conclusion": "success", "run_id": 111, "head_sha": new_sha, "run_attempt": 1},
                            {"id": 2, "name": "linux (linux-clang-tsan)", "conclusion": "success", "run_id": 111, "head_sha": new_sha, "run_attempt": 1},
                        ],
                    }
                if endpoint.startswith("runs/111/artifacts"):
                    return {
                        "total_count": 1,
                        "artifacts": [
                            {
                                "id": 888, "name": f"ccache-candidate-{WINDOWS}", "expired": False,
                                "size_in_bytes": len(cand_zip),
                                "workflow_run": {"id": 111, "head_sha": new_sha, "head_branch": "main", "head_repository_id": 99},
                            }
                        ],
                    }
                if endpoint == "artifacts/888/zip":
                    output.write(cand_zip)
                    output.seek(0)
                    return None
                raise AssertionError(f"unexpected endpoint: {endpoint}")

            # 1. Unadopted Windows MSYS2 candidate must be rejected without clobbering relay.
            adopted = dict(msys2_source="lockfile", adopted_id="f" * 16)
            with mock.patch.object(writer, "api", side_effect=fake_api), \
                    mock.patch.object(writer, "git", return_value=main_tip), \
                    mock.patch.object(writer, "repo_api", return_value={"status": "ahead", "behind_by": 0}):
                res = writer.fetch_newer_candidates(
                    CONFIG, {WINDOWS}, old_win, "ok", [WINDOWS], [], relay,
                    channel_run_number=10, adopted_windows=adopted,
                )
            self.assertEqual(res["channel_json"], old_win)
            self.assertEqual((relay / WINDOWS / oci.ARCHIVE).read_bytes(), b"compatible-ghcr-win")

            # 2. Non-ancestor / diverged head_sha must be rejected before checking jobs or downloading.
            with mock.patch.object(writer, "api", side_effect=fake_api), \
                    mock.patch.object(writer, "git", return_value=main_tip), \
                    mock.patch.object(writer, "repo_api", return_value={"status": "diverged", "behind_by": 1}):
                res2 = writer.fetch_newer_candidates(
                    CONFIG, {WINDOWS}, old_win, "ok", [WINDOWS], [], relay,
                    channel_run_number=10, adopted_windows=dict(msys2_source="lockfile", adopted_id="9" * 16),
                )
            self.assertEqual(res2["channel_json"], old_win)
            self.assertEqual((relay / WINDOWS / oci.ARCHIVE).read_bytes(), b"compatible-ghcr-win")

    def test_preflight_does_not_starve_when_newer_run_uploads_zero_candidates(self):
        # Run 11 uploaded LINUX candidate; Run 12 overlaid it, had 0 misses, and uploaded 0 candidates.
        # Run 11's preflight must still publish instead of being starved by artifact-less Run 12.
        sha11 = "a" * 40
        sha12 = "b" * 40
        run11 = dict(
            status="completed", id=111, workflow_id=42, path=writer.WORKFLOW, event="push", head_branch="main",
            head_repository=dict(full_name=oci.REPO, id=99), head_sha=sha11, conclusion="success",
            run_number=11, run_attempt=1, created_at="2026-12-31T00:00:00Z",
        )
        run12 = dict(run11, id=112, run_number=12, head_sha=sha12, created_at="2026-12-31T00:05:00Z")
        jobs11 = [dict(id=n, name=name, run_id=111, head_sha=sha11, conclusion="success", run_attempt=1)
                  for n, name in enumerate(sorted(writer.CHECKS), 1)]
        jobs12 = [dict(id=n + 10, name=name, run_id=112, head_sha=sha12, conclusion="success", run_attempt=1)
                  for n, name in enumerate(sorted(writer.CHECKS), 1)]
        art11 = dict(
            id=501, name=writer.PREFIX + LINUX, expired=False, size_in_bytes=123,
            workflow_run=dict(id=111, head_sha=sha11, head_branch="main", head_repository_id=99),
        )
        newer_artifacts = []

        def fake_api(endpoint):
            if endpoint == "workflows/ci.yml":
                return dict(id=42, path=writer.WORKFLOW)
            if endpoint == "runs/111":
                return run11
            if endpoint.startswith("runs/111/attempts/1/jobs?"):
                return dict(total_count=len(jobs11), jobs=jobs11)
            if endpoint.startswith("runs/111/artifacts?"):
                return dict(total_count=1, artifacts=[art11])
            if endpoint.startswith("runs/112/attempts/1/jobs?"):
                return dict(total_count=len(jobs12), jobs=jobs12)
            if endpoint.startswith("runs/112/artifacts?"):
                return dict(total_count=len(newer_artifacts), artifacts=newer_artifacts)
            if endpoint.startswith("workflows/42/runs?branch=main&event=push&status=success"):
                return dict(total_count=2, workflow_runs=[run12, run11])
            raise AssertionError(f"unexpected endpoint: {endpoint}")

        env = dict(
            GITHUB_EVENT_NAME="workflow_run", GITHUB_EVENT_PATH="event",
            GITHUB_SHA=sha12, GITHUB_REPOSITORY=oci.REPO, GITHUB_REF=oci.MAIN,
        )
        with mock.patch.dict(os.environ, env), \
                mock.patch.object(writer, "live_config", return_value=(sha12, CONFIG)), \
                mock.patch.object(writer, "load", return_value={"workflow_run": run11}), \
                mock.patch.object(writer, "api", side_effect=fake_api), \
                mock.patch.object(writer, "git", return_value=""):
            plan = writer.preflight()
        self.assertEqual(plan["run_id"], 111)
        self.assertEqual(plan["artifacts"], {LINUX: 501})

        # Once Run 12 ALSO has a verified candidate for LINUX, Run 11 IS superseded.
        newer_artifacts.append(dict(
            art11, id=502,
            workflow_run=dict(id=112, head_sha=sha12, head_branch="main", head_repository_id=99),
        ))
        with mock.patch.dict(os.environ, env), \
                mock.patch.object(writer, "live_config", return_value=(sha12, CONFIG)), \
                mock.patch.object(writer, "load", return_value={"workflow_run": run11}), \
                mock.patch.object(writer, "api", side_effect=fake_api), \
                mock.patch.object(writer, "git", return_value=""):
            superseded = writer.preflight()
        self.assertEqual(superseded, {})

    def test_fails_safe_on_missing_tsan_proof_or_api_error_and_rejects_bad_cli_json(self):
        old_channel = {LINUX: entry(LINUX, number=10)}
        new_sha = "b" * 40
        with tempfile.TemporaryDirectory() as tmp:
            relay = Path(tmp) / "relay"
            (relay / LINUX).mkdir(parents=True)
            (relay / LINUX / oci.ARCHIVE).write_bytes(b"original-relay")

            # 1. Newer run lacks successful linux-clang-tsan proof -> must keep old channel untouched.
            def missing_tsan_api(endpoint, *, output=subprocess.PIPE):
                if endpoint == "workflows/ci.yml":
                    return {"id": 42, "path": writer.WORKFLOW}
                if endpoint.startswith("workflows/42/runs?"):
                    return {"workflow_runs": [self._run_row(111, 11, new_sha)]}
                if endpoint.startswith("runs/111/attempts/1/jobs"):
                    return {
                        "total_count": 1,
                        "jobs": [
                            {"id": 1, "name": "all checks", "conclusion": "success", "run_id": 111, "head_sha": new_sha, "run_attempt": 1},
                        ],
                    }
                raise AssertionError(f"unexpected endpoint: {endpoint}")

            with mock.patch.object(writer, "api", side_effect=missing_tsan_api), \
                    mock.patch.object(writer, "git", return_value=new_sha):
                res = writer.fetch_newer_candidates(
                    CONFIG, {LINUX}, old_channel, "ok", [LINUX], [], relay, channel_run_number=10
                )
            self.assertEqual(res["channel_json"], old_channel)
            self.assertEqual((relay / LINUX / oci.ARCHIVE).read_bytes(), b"original-relay")

            # 2. API transport error -> must keep old channel untouched without raising.
            with mock.patch.object(writer, "api", side_effect=subprocess.CalledProcessError(1, ["gh"])):
                res2 = writer.fetch_newer_candidates(
                    CONFIG, {LINUX}, old_channel, "ok", [LINUX], [], relay, channel_run_number=10
                )
            self.assertEqual(res2["channel_json"], old_channel)
            self.assertEqual((relay / LINUX / oci.ARCHIVE).read_bytes(), b"original-relay")

            # 3. Non-dict CHANNEL_JSON in CLI fetch-newer is rejected cleanly.
            cli_env = dict(
                DOCS_ONLY="false", CTEST_FILTER="", PRESETS=json.dumps([LINUX]),
                TSAN="false", FULL="false", WINDOWS="false", WINDOWS_CONTROL="false",
                FETCH_PRESETS=json.dumps([LINUX]), CHANNEL_JSON="[]",
                CHANNEL_STATUS="ok", READY="[]", REJECTED="[]", RUNNER_TEMP=tmp,
            )
            with mock.patch.object(sys, "argv", ["publisher", "fetch-newer"]), \
                    mock.patch.dict(os.environ, cli_env), \
                    mock.patch.object(oci, "read_config", return_value=CONFIG):
                with self.assertRaisesRegex(ValueError, "invalid channel json"):
                    writer.main()


if __name__ == "__main__":
    unittest.main()
