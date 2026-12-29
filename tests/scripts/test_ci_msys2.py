"""Offline regression tests for the Windows CI toolchain and publication gates."""

import copy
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
import textwrap
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import ci_cache_policy as policy
import ci_msys2 as ci

WORKFLOW = (ROOT / ".github/workflows/msys2-weekly.yml").read_text(encoding="utf-8")
ENV = (ROOT / ".github/actions/msys2-env/action.yml").read_text(encoding="utf-8")
VERIFY = (ROOT / ".github/actions/windows-verify/action.yml").read_text(encoding="utf-8")
RAW = "gcc 16.2.0-9\nheaders 1:2.3-4\n"
D1 = "sha256:" + "1" * 64
D2 = "sha256:" + "2" * 64
PAIR = {p: dict(digest="sha256:" + ci.sha(p), archive_sha256=ci.sha("archive-" + p),
                packages_hash=ci.sha("packages-" + p)) for p in ci.PROFILES}


def find_bash() -> str | None:
    """Find POSIX Bash, skipping the Windows System32 WSL launcher."""
    for directory in os.environ.get("PATH", "").split(os.pathsep):
        if not directory or "system32" in directory.lower():
            continue
        candidate = shutil.which("bash", path=directory)
        if candidate:
            return candidate
    return None


BASH = find_bash()


def run(n):
    return dict(run_number=n, run_id=n + 100, run_attempt=1, source_sha="a" * 40)


def archive(name="msys64/usr/bin/bash.exe", kind=tarfile.REGTYPE, data=b"abc"):
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w") as tf:
        entry = tarfile.TarInfo(name)
        entry.type = kind
        if kind != tarfile.REGTYPE:
            entry.linkname = "../../outside"
        entry.size = len(data)
        tf.addfile(entry, io.BytesIO(data))
    return out.getvalue()


class OfflineTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.config = ci.read_config()

    def write(self, name, value):
        path = self.root / name
        path.write_bytes(value if isinstance(value, bytes) else ci.encode(value).encode())
        return path

    def cli(self, *args, fails=False):
        output = self.root / "outputs"
        output.write_bytes(b"")
        proc = subprocess.run([sys.executable, "-S", ci.__file__, *args], cwd=self.root,
                              env={**os.environ, "GITHUB_OUTPUT": str(output)}, capture_output=True, text=True)
        if fails:
            self.assertNotEqual(proc.returncode, 0)
            self.assertEqual(output.read_bytes(), b"")
            self.assertNotIn("Traceback", proc.stderr)
            return
        self.assertEqual(proc.returncode, 0, proc.stderr)
        result = json.loads(proc.stdout)
        fields = dict(line.split("=", 1) for line in output.read_text(encoding="utf-8").splitlines())
        self.assertEqual(fields, {k: v if isinstance(v, str) else ci.encode(v) for k, v in result.items()})
        return result

    def test_initial_settings_and_package_contract(self):
        config = self.cli("read-config")
        self.assertIs(config["schedule_enabled"], False)
        self.assertIs(config["publish_enabled"], False)
        self.assertEqual(config["ci_source"], "cache")
        self.assertEqual(config["weekly_seed_cap_bytes"], 300_000_000)
        self.assertEqual(config["cache_limit_bytes"], 10_000_000_000)
        self.assertEqual(config["cache_headroom_bytes"], 200_000_000)
        self.assertEqual(config["release_pkg_hash"], "799b0a974204")
        self.assertEqual(config["control_pkg_hash"], "434bfe660160")
        self.assertNotIn("grpc", config["release_packages"])
        self.assertNotIn("jsonschema", config["control_packages"])
        combined = copy.deepcopy(self.config)
        combined["profiles"]["release"]["packages"].append("mingw-w64-ucrt-x86_64-grpc")
        with self.assertRaises(ValueError):
            ci.read_config(self.write("combined.json", combined))
        for key, bad in (("schema", True), ("recipe_version", 0), ("schedule_enabled", 1),
                         ("publish_enabled", "false"), ("ci_source", "latest"), ("registry", "foo"),
                         ("retention_count", -1), ("cache_headroom_bytes", 2**40),
                         ("cache_limit_bytes", 10 * 2**30), ("cache_headroom_bytes", 199_999_999),
                         ("weekly_seed_cap_bytes", True), ("weekly_seed_cap_bytes", 1.5),
                         ("weekly_seed_cap_bytes", 0), ("weekly_seed_cap_bytes", 9_800_000_001)):
            with self.subTest(key=key), self.assertRaises(ValueError):
                ci.read_config(self.write("bad.json", {**self.config, key: bad}))

    def test_package_identity_and_comparison(self):
        def normalize(raw, profile="release", version=1):
            output = self.root / "normalized"
            result = self.cli("normalize-packages", "--profile", profile, "--recipe-version", str(version),
                              "--input", self.write("pacman", raw.encode()), "--output", output)
            self.assertEqual(result["packages_hash"], hashlib.sha256(output.read_bytes()).hexdigest())
            return result["packages_hash"]

        first = normalize(RAW)
        self.assertEqual(first, normalize("headers   1:2.3-4\r\ngcc 16.2.0-9\r\n"))
        self.assertNotEqual(first, normalize(RAW, "control"))
        changed = normalize(RAW.replace("2.3", "2.4"))
        self.assertNotEqual(first, changed)
        self.cli("normalize-packages", "--input", self.root / "pacman", "--profile", "release",
                 "--expected-packages-hash", first, fails=True)
        self.assertNotEqual(first, normalize(RAW, version=2))
        for raw in ("", "\n", RAW + "\n", RAW + RAW, "gcc", "gcc 1 extra", "-gcc 1", "gcc /bad"):
            with self.subTest(raw=raw), self.assertRaises(ValueError):
                ci.normalize_packages(raw, "release", 1)
        base = ci.build_channel_manifest(None, "", copy.deepcopy(PAIR), 1, run(1), 3, bootstrap=True)
        base["profiles"]["release"]["packages_hash"] = first
        args = ["compare-channel", "--control-packages-hash", PAIR["control"]["packages_hash"],
                "--release-packages-hash", first]
        self.cli(*args, fails=True)
        self.assertTrue(self.cli(*args, "--bootstrap")["needs_update"])
        self.cli(*args, "--bootstrap", "--fetch-failed", fails=True)
        args += ["--current-manifest", self.write("base", base)]
        self.assertFalse(self.cli(*args)["needs_update"])
        self.cli(*args, "--fetch-failed", fails=True)
        self.cli(*args, "--bootstrap", fails=True)
        args[4] = changed
        self.assertEqual(self.cli(*args), dict(needs_update=True, release_changed=True,
                                               control_changed=False, reason="packages_changed"))

    def test_archive_hygiene_and_corruption(self):
        def verify(data, expected=None):
            path = self.write("test.tar", data)
            ci.verify_archive(path, expected or hashlib.sha256(data).hexdigest())

        raw = archive()
        verify(raw)
        self.cli("verify-archive", "--archive", self.root / "test.tar",
                 "--expected-sha256", hashlib.sha256(raw).hexdigest())
        with self.assertRaises(ValueError):
            verify(raw, "f" * 64)
        for path in ("msys64/usr/share/git/credentials", "msys64/ucrt64/lib/python/site-packages/credentials.py",
                     "msys64/usr/lib/python/credentials/__init__.py", "msys64/usr/share/doc/git/credentials.json"):
            with self.subTest(allowed=path):
                verify(archive(path))
        for path in ("../file", "msys64/../file", "msys64/.. /file", "/msys64/file", "C:/file",
                     r"msys64\..\file", "msys64/usr/x:stream", "msys64/.GIT/config", "msys64/home/a",
                     "msys64/var/cache/pacman/pkg/foo", "msys64/root/.netrc", "msys64/etc/pacman.d/gnupg/a",
                     "msys64/etc/.ssh/private", "msys64/.git-credentials", "msys64/.aws/config",
                     "msys64/.docker/config.json", "msys64/etc/.netrc", "msys64/etc/credentials",
                     "msys64/etc/id_rsa", "msys64/usr/lib/id_ed25519", "msys64/etc/.gnupg/private-keys-v1.d/k",
                     "msys64/usr/file\x7f", "msys64/dev/null", "msys64/etc/mtab"):
            with self.subTest(path=path), self.assertRaises(ValueError):
                verify(archive(path))
        for data in (b"broken", raw[:1024], raw[:1024] + b"x" + raw[1025:], raw + raw, archive(kind=tarfile.SYMTYPE),
                     archive(kind=tarfile.LNKTYPE), archive(kind=tarfile.FIFOTYPE)):
            with self.assertRaises((ValueError, tarfile.TarError)):
                verify(data)
        if shutil.which("zstd"):
            compressed = subprocess.check_output(["zstd", "-qc"], input=raw)
            verify(compressed)
            with self.assertRaises((ValueError, tarfile.TarError)):
                verify(compressed[:-2])

    @staticmethod
    def cache_snapshot(used, absent=()):
        # Non-main copies consume space but cannot satisfy a missing main cache.
        stamp = "2026-01-01T00:00:00Z"
        rows = [dict(id=i, key=prefixes[0] + "fixture", size_in_bytes=1_000_000,
                     ref="refs/pull/1/merge" if name in absent else "refs/heads/main",
                     created_at=stamp, last_accessed_at=stamp, version="v1")
                for i, (name, prefixes, _) in enumerate(policy.NON_CCACHE_RESERVES, 1)]
        rows[0]["size_in_bytes"] = used - (len(rows) - 1) * 1_000_000
        pages = [dict(total_count=len(rows), actions_caches=page) for page in (rows[:4], rows[4:])]
        return pages, dict(active_caches_count=len(rows), active_caches_size_in_bytes=used)

    def test_weekly_reserves_missing_main_caches_even_when_main_grants_nothing(self):
        config = {**self.config, "publish_enabled": True}
        idle = dict.fromkeys(ci.ACTIVE_STATES, {"total_count": 0, "workflow_runs": []})
        missing = {name for name, _, _ in policy.NON_CCACHE_RESERVES} - {"workbench-node-modules", "consumer-fixtures"}
        for used, absent, reserve in ((9_500_000_000, {"node-modules"}, 250_000_000),
                                      (8_700_000_000, missing, 1_010_000_000)):
            pages, usage = self.cache_snapshot(used, absent)
            main = policy.compute_budget_plan(
                caches=[row for page in pages for row in page["actions_caches"]],
                usage_bytes=used, usage_count=usage["active_caches_count"], now_epoch=0,
                weekly_seed_reserve_bytes=config["weekly_seed_cap_bytes"])
            self.assertEqual(main.reason, "over-budget")
            self.assertEqual((main.allow_map, main.msys2_allow_map), ({}, {}))
            self.assertEqual(main.dynamic_reserve_bytes, reserve)
            room = 9_800_000_000 - used - reserve
            for amount in (room, room + 1, 300_000_000):
                with self.subTest(used=used, amount=amount):
                    result = ci.check_cache_budget(pages, usage, amount, config, **idle)
                    self.assertEqual(result["dynamic_reserve_bytes"], reserve)
                    self.assertEqual(result["projected_bytes"], used + reserve + amount)
                    self.assertEqual(result["allow_seed"], amount == room)
                    self.assertEqual(result["reason"], "ok" if amount == room else "capacity")

    def test_cache_limits_and_coordination(self):
        caches, usage = self.cache_snapshot(9_500_000_000)
        idle = dict(total_count=0, workflow_runs=[])
        busy = dict(total_count=1, workflow_runs=[{"id": 1}])
        enabled = {**self.config, "publish_enabled": True}
        cap = 300_000_000
        self.assertTrue(ci.check_cache_budget(caches, usage, cap, self.config)["allow_seed"])
        states = ("queued", "in_progress", "waiting", "requested", "pending")
        all_idle = dict.fromkeys(states, idle)
        self.assertTrue(ci.check_cache_budget(caches, usage, cap, enabled, **all_idle)["allow_seed"])
        empty = {"total_count": 0, "actions_caches": []}
        unused = dict(active_caches_count=0, active_caches_size_in_bytes=0)
        measured = ci.check_cache_budget(empty, unused, 1_500_000_000, enabled, **all_idle)
        self.assertFalse(measured["allow_seed"])
        self.assertEqual(measured["reason"], "weekly_seed_cap")
        self.assertEqual(ci.check_cache_budget(caches, usage, cap, enabled, **all_idle)["projected_bytes"],
                         9_800_000_000)
        over = copy.deepcopy(caches)
        over[0]["actions_caches"][0]["size_in_bytes"] += 1
        above = {**usage, "active_caches_size_in_bytes": 9_500_000_001}
        self.assertEqual(ci.check_cache_budget(over, above, cap, enabled, **all_idle)["reason"], "capacity")
        self.assertEqual(measured["projected_bytes"], 1_500_000_000 + 1_370_000_000)
        for field in ("key", "ref"):
            bad = copy.deepcopy(caches)
            del bad[0]["actions_caches"][0][field]
            self.assertFalse(ci.check_cache_budget(bad, usage, 1, self.config)["allow_seed"])
        for amount in (cap + 1, 1_300_000_000, 3 * 2**30, -1, True):
            self.assertFalse(ci.check_cache_budget(caches, usage, amount, self.config)["allow_seed"])
        for pages in ([], caches[:1], caches[:1] * 2, [None], [{}]):
            self.assertFalse(ci.check_cache_budget(pages, usage, 1, self.config)["allow_seed"])
        for u in ({}, {**usage, "active_caches_size_in_bytes": 0}, {**usage, "active_caches_count": 1}):
            self.assertFalse(ci.check_cache_budget(caches, u, 1, self.config)["allow_seed"])
        for state in states:
            for response in (None, {}, busy, {**busy, "workflow_runs": []}, {**busy, "total_count": 0}):
                with self.subTest(state=state, response=response):
                    runs = {**all_idle, state: response}
                    self.assertFalse(ci.check_cache_budget(caches, usage, 1, enabled, **runs)["allow_seed"])
        args = ["check-cache-budget", "--caches", self.write("pages", caches),
                "--usage", self.write("usage", usage), "--candidate-bytes", str(cap)]
        self.assertTrue(self.cli(*args)["allow_seed"])
        publish = ["--config", self.write("config", enabled), *args]
        self.assertFalse(self.cli(*publish)["allow_seed"])
        for state in states:
            publish.extend(["--" + state.replace("_", "-"), self.write(state, idle)])
        self.assertTrue(self.cli(*publish)["allow_seed"])
        self.write("waiting", busy)
        self.assertFalse(self.cli(*publish)["allow_seed"])
        self.write("usage", b"{")
        self.assertFalse(self.cli(*args)["allow_seed"])

    def test_either_observer_can_stop_overlapping_compiler_cache_uploads(self):
        config = {**self.config, "publish_enabled": True}
        settings = self.write("enabled.json", config)
        idle = {"total_count": 0, "workflow_runs": []}
        busy = {"total_count": 1, "workflow_runs": [{"status": "in_progress"}]}
        pages = {"total_count": 0, "actions_caches": []}
        usage = {"active_caches_count": 0, "active_caches_size_in_bytes": 0}
        for main_sees_weekly, weekly_sees_main in ((True, False), (False, True), (True, True), (False, False)):
            def get(url, token, timeout):
                if "/actions/caches?" in url:
                    return 200, pages
                if url.endswith("/actions/cache/usage"):
                    return 200, usage
                return 200, busy if main_sees_weekly and "status=in_progress" in url else idle

            main = policy.plan_budget(repo="owner/repo", ref="refs/heads/main", event="push", sha="a" * 40,
                                      remote_main_sha="a" * 40, token="dummy", http_get=get, msys2_config=settings)
            observed = dict.fromkeys(ci.ACTIVE_STATES, idle)
            if weekly_sees_main:
                observed["in_progress"] = busy
            weekly = ci.check_cache_budget(pages, usage, 300_000_000, config, **observed)
            self.assertEqual(bool(main.allow_map), not main_sees_weekly)
            self.assertEqual(weekly["allow_seed"], not weekly_sees_main)
            # Both saves remain possible only when neither observer sees the other workflow.
            self.assertEqual(bool(main.allow_map) and weekly["allow_seed"], not (main_sees_weekly or weekly_sees_main))

    def test_guard_rejects_invalid_pair_stale_rerun_and_conflicting_candidate(self):
        first = ci.build_channel_manifest(None, "", PAIR, 1, run(10), 3, bootstrap=True)
        second = ci.build_channel_manifest(first, D1, PAIR, 2, run(11), 3)
        with self.assertRaises(ValueError):
            ci.build_channel_manifest(first, D1, PAIR, 2, {**run(9), "run_attempt": 4}, 3)
        ci.validate_publish_guard(first, D1, D1, 10, second)
        # The candidate can match live history perfectly while the recorded base digest differs.
        with self.assertRaisesRegex(ValueError, "channel digest changed"):
            ci.validate_publish_guard(first, D1, D2, 10, second)
        for live, digest, seq in ((None, D1, 10), (first, D2, 10), (first, D1, 9), (second, D2, 11)):
            with self.assertRaises(ValueError):
                ci.validate_publish_guard(live, digest, D1, seq, second)
        for patch in ({"sequence": 10}, {"run_number": 9}, {"env_id": "wrong"}, {"history": []},
                      {"profiles": {"control": PAIR["control"]}}, {"profiles": list(ci.PROFILES)},
                      {"run_attempt": True}):
            with self.assertRaises(ValueError):
                ci.validate_publish_guard(first, D1, D1, 10, {**second, **patch})
        with self.assertRaises(ValueError):
            ci.validate_publish_guard(first, D1, "", 0, first, bootstrap=True)
        third = ci.build_channel_manifest(second, D2, PAIR, 3, run(12), 3)
        fourth = ci.build_channel_manifest(third, "sha256:" + "3" * 64, PAIR, 4, run(13), 3)
        self.assertEqual(len(fourth["history"]), 2)
        for target in (D1, "latest"):
            with self.assertRaises(ValueError):
                ci.plan_rollback(fourth, D2, target, run(14), 3)
        del fourth["history"][0]["run_id"]
        with self.assertRaises(KeyError):
            ci.plan_rollback(fourth, D2, D2, run(14), 3)

    def test_local_oci_switch_and_rollback(self):
        blobs = self.root / "blobs/sha256"
        blobs.mkdir(parents=True)
        self.write("oci-layout", {"imageLayoutVersion": "1.0.0"})

        def put(media, data):
            digest = hashlib.sha256(data).hexdigest()
            (blobs / digest).write_bytes(data)
            return dict(mediaType=media, digest="sha256:" + digest, size=len(data))

        def artifact(media, data):
            kind = "application/vnd.oci.image.manifest.v1+json"
            manifest = dict(schemaVersion=2, mediaType=kind, layers=[put(media, data)],
                            config=put("application/vnd.oci.empty.v1+json", b"{}"))
            return put(kind, ci.encode(manifest).encode())

        def read(descriptor):
            data = (blobs / descriptor["digest"][7:]).read_bytes()
            self.assertEqual("sha256:" + hashlib.sha256(data).hexdigest(), descriptor["digest"])
            self.assertEqual(len(data), descriptor["size"])
            return data

        def switch(path, current=None, base=""):
            candidate = artifact("application/json", path.read_bytes())
            self.assertEqual(read(json.loads(read(candidate))["layers"][0]), path.read_bytes())
            guard = ["validate-publish-guard", "--candidate-manifest", path]
            if current is None:
                self.cli(*guard, "--bootstrap", "--base-sequence", "0")
            else:
                self.cli(*guard, "--live-manifest", current, "--live-digest", base, "--base-digest", base,
                         "--base-sequence", str(ci.load(current)["sequence"]))
            candidate["annotations"] = {"org.opencontainers.image.ref.name": "current"}
            self.write("next", dict(schemaVersion=2, manifests=[candidate])).replace(self.root / "index.json")
            if shutil.which("skopeo"):
                # Keep Windows drive letters out of the colon-delimited OCI reference.
                raw = subprocess.check_output(["skopeo", "inspect", "--raw", "oci:.:current"], cwd=self.root)
                self.assertEqual(raw, read(candidate))
            return candidate["digest"]

        def metadata(n):
            return ["--source-sha", "a" * 40, "--run-id", str(100 + n), "--run-number", str(n),
                    "--run-attempt", "1", "--output", self.root / str(n)]

        def build(n, *args):
            profiles = []
            hashes = []
            for p in ci.PROFILES:
                text = RAW + f"{p} {n}-1\n"
                packages = ci.sha(ci.encode(ci.normalize_packages(text, p, self.config["recipe_version"])))
                data = archive("msys64/var/lib/pacman/test", data=text.encode())
                env = artifact("application/vnd.oci.image.layer.v1.tar", data)
                payload = read(json.loads(read(env))["layers"][0])
                archive_hash = hashlib.sha256(data).hexdigest()
                ci.verify_archive(self.write("test.tar", payload), archive_hash)
                profiles.extend([f"--{p}-digest", env["digest"], f"--{p}-packages-hash", packages])
                hashes.extend([f"--{p}-archive-sha256", archive_hash])
            computed = self.cli("compute-env-id", *hashes)
            result = self.cli("build-channel-manifest", *metadata(n), *profiles, *hashes, *args)
            self.assertEqual(result["env_id"], computed["env_id"])
            return self.root / str(n)

        first = build(1, "--bootstrap")
        d1 = switch(first)
        args = ["--current-manifest", first, "--base-digest", d1]
        second = build(2, *args)
        late = build(3, *args)
        d2 = switch(second, first, d1)
        self.assertNotEqual(d1, d2)
        self.cli("validate-publish-guard", "--live-manifest", second, "--live-digest", d2, "--base-digest", d1,
                 "--base-sequence", "1", "--candidate-manifest", late, fails=True)
        self.assertEqual(ci.load(self.root / "index.json")["manifests"][0]["digest"], d2)
        self.cli("plan-rollback", *metadata(8), "--current-manifest", second, "--base-digest", d2,
                 "--target-digest", d1)
        restored = self.root / "8"
        self.assertNotIn(switch(restored, second, d2), (d1, d2))
        self.assertEqual(ci.load(restored)["profiles"], ci.load(first)["profiles"])
        self.assertEqual(self.cli("inspect-channel", "--current-manifest", restored)["sequence"], 3)


class WorkflowTests(unittest.TestCase):
    @staticmethod
    def job(name):
        return re.split(r"\n  [a-z-]+:\n", WORKFLOW.split(f"\n  {name}:\n")[1], maxsplit=1)[0]

    def test_workflow_boundaries(self):
        self.assertIn("cron: '17 18 * * 6'", WORKFLOW)
        self.assertIn("default: validate", WORKFLOW)
        self.assertNotIn("pull_request", WORKFLOW)
        self.assertIn("\npermissions:\n  contents: read\nconcurrency:\n  group: msys2-weekly-main\n"
                      "  cancel-in-progress: false", WORKFLOW)
        self.assertNotIn("actions: write", WORKFLOW)
        self.assertNotIn("gh run cancel", WORKFLOW)
        self.assertNotIn("/cancel", WORKFLOW)
        self.assertEqual(WORKFLOW.count("packages: write"), 1)
        self.assertNotIn("      packages:", self.job("resolve"))
        self.assertIn("github.event_name != 'schedule' || needs.resolve.outputs.schedule_enabled == 'true'",
                      self.job("baseline"))
        self.assertIn("needs.resolve.outputs.action == 'validate'", self.job("prepare"))
        self.assertIn("cache: false", self.job("prepare"))
        for job in ("resolve", "prepare", "compare", "verify", "validate-reuse"):
            with self.subTest(job=job):
                self.assertNotIn("permissions:", self.job(job))
                self.assertNotIn("actions/cache/", self.job(job))
                self.assertNotIn("oras ", self.job(job))
        self.assertNotIn("actions/cache", self.job("validate-reuse"))
        self.assertEqual(WORKFLOW.count("actions/cache/save@"), 2)
        for name in ("baseline", "seed", "publish"):
            gate = self.job(name).split("    if: >-\n", 1)[1].split("\n    runs-on:", 1)[0]
            with self.subTest(gate=name):
                self.assertIn("github.ref == 'refs/heads/main'", gate)
                self.assertIn("github.repository == 'rahanahu/vehicle-sil'", gate)
                self.assertIn("needs.resolve.outputs.publish_enabled == 'true'", gate)
        publish = self.job("publish")
        for token in ("actions: read", "packages: write", "github.ref == 'refs/heads/main'",
                      "github.repository == 'rahanahu/vehicle-sil'", "publish_enabled == 'true'",
                      "schedule_enabled == 'true'", "action != 'validate'", "!cancelled()",
                      "needs.verify.result == 'success'", "needs.verify-seed.result == 'success'"):
            self.assertIn(token, publish)
        self.assertEqual(WORKFLOW.count("oras tag "), 1)
        self.assertLess(publish.index("cmp channel.json"), publish.index("validate-publish-guard"))
        self.assertLess(publish.index("validate-publish-guard"), publish.index("oras tag "))
        seed = self.job("seed")
        for token in ("publish_enabled == 'true'", "needs.verify.result == 'success'", "actions: read",
                      "queued in_progress waiting requested pending", "ci.yml/runs?branch=main",
                      "--candidate-bytes", "--paginate --slurp"):
            self.assertIn(token, seed)
        self.assertLess(seed.index("allow_seed != 'true'"), seed.index("actions/cache/save@"))
        self.assertIn("fail-on-cache-miss: true", self.job("verify-seed"))
        self.assertIn('[[ $HIT == true', self.job("verify-seed"))
        self.assertIn('.ref == "refs/heads/main"', self.job("verify-seed"))
        self.assertIn("needs.compare.outputs.needs_update == 'true'", self.job("verify"))

    def test_pair_comparison_and_seed_size_include_both_profiles(self):
        compare = self.job("compare")
        for profile, name in (("release", "r"), ("control", "c")):
            self.assertIn(f'{profile}=candidate-{profile}', compare)
            self.assertIn(f'{name}=$(hash "$' + profile + '/msys64.tar.zst")', compare)
            self.assertIn(f'{name}h=$(hash "$' + profile + '/packages.json")', compare)
            self.assertIn(f'--{profile}-archive-sha256 "$' + name + '"', compare)
            self.assertIn(f'--{profile}-packages-hash "$' + name + 'h"', compare)
        seed = self.job("seed")
        for line in ("total=0", "for profile in release control; do", "dir=verified-$profile",
                     'bytes=$(stat -c%s "$dir/ccache.tar.zst")', "total=$((total + bytes))",
                     'echo "bytes=$total" >> "$GITHUB_OUTPUT"', 'CANDIDATE_BYTES: ${{ steps.keys.outputs.bytes }}',
                     '--candidate-bytes "$CANDIDATE_BYTES"'):
            self.assertIn(line, seed)

    def test_live_publication_guards_are_mandatory_on_reruns(self):
        publish = self.job("publish")
        self.assertIn("needs: [resolve, baseline, prepare, compare, verify, seed, verify-seed]", publish)
        self.assertIn("needs.seed.result == 'success' && needs.verify-seed.result == 'success'))\n", publish)
        self.assertIn("set -euo pipefail", publish)
        guard = ('python3 -S scripts/ci_msys2.py validate-publish-guard "${guard[@]}" \\\n'
                 '            --base-digest "$BASE_DIGEST" --base-sequence "$BASE_SEQUENCE" '
                 '--candidate-manifest channel.json\n')
        self.assertIn(guard, publish)
        final = publish.split(guard, 1)[1].split("oras tag ", 1)[0]
        self.assertEqual(textwrap.dedent(final).strip(), "require_live_seeds\nrequire_main\nstage=switch")
        before = publish.split("oras push ", 1)[0]
        self.assertIn("\n          require_main\n          require_live_seeds\n", before)
        self.assertNotIn("|| true", before)
        for profile in ci.PROFILES:
            self.assertIn(profile.upper() + "_KEY: ${{ needs.seed.outputs." + profile + "_key }}", publish)
        for assertion in ('if [[ $MODE != rollback ]]; then', 'for profile in release control; do',
                          'key=$RELEASE_KEY', 'key=$CONTROL_KEY', 'gh api --paginate --slurp',
                          'actions/caches?ref=refs%2Fheads%2Fmain&key=$key', '.key == $key',
                          '.ref == "refs/heads/main"', '.size_in_bytes | type == "number" and . > 0',
                          'git ls-remote origin refs/heads/main', '$GITHUB_SHA'):
            self.assertIn(assertion, before)
        self.assertIn("git ls-remote origin refs/heads/main", self.job("resolve"))
        self.assertEqual(self.job("seed").count("run: *require-main\n      - uses: actions/cache/save@"), 2)

    @unittest.skipUnless(BASH, "requires POSIX Bash")
    def test_publish_rejects_stale_or_unreachable_main_before_any_registry_write(self):
        publish = self.job("publish").split("      - if: failure()", 1)[0]
        script = textwrap.dedent(publish.split("        run: |\n", 1)[1])
        self.assertIn("oras push ", script)
        # Run the entire publication shell. Record calls outside the subshell used for pushes.
        mocks = r"""
            git() {
              echo "git $*" >> calls
              printf '%s\trefs/heads/main\n' "$TIP"
              return "$GIT_STATUS"
            }
            oras() { echo "oras $1" >> calls; return 1; }
            gh() { echo "gh $1" >> calls; return 1; }
        """
        def diagnostics(proc):
            return f"{proc.args!r} rc={proc.returncode} stdout={proc.stdout!r} stderr={proc.stderr!r}"

        for mode in ("bootstrap", "update", "rollback"):
            for tip, status, expected in (("b" * 40, "0", 1), ("a" * 40, "1", 1), ("a" * 40, "128", 128)):
                with self.subTest(mode=mode, status=status), tempfile.TemporaryDirectory() as tmp:
                    env = dict(os.environ, MODE=mode, GITHUB_SHA="a" * 40, TIP=tip, GIT_STATUS=status,
                               GITHUB_STEP_SUMMARY="summary", BASE_DIGEST="" if mode == "bootstrap" else D1,
                               GITHUB_RUN_ID="10", GITHUB_RUN_ATTEMPT="2", GITHUB_RUN_NUMBER="20",
                               REGISTRY="local", CHANNEL="current")
                    # Keep multiline shell quoting and absolute paths out of Win32-to-MSYS2 argv.
                    root = Path(tmp)
                    (root / "run.sh").write_text(mocks + script, encoding="utf-8", newline="\n")
                    syntax = subprocess.run([BASH, "-n", "run.sh"], env=env, cwd=tmp,
                                            capture_output=True, encoding="utf-8", errors="replace")
                    self.assertEqual(syntax.returncode, 0, diagnostics(syntax))
                    proc = subprocess.run([BASH, "run.sh"], env=env, cwd=tmp,
                                          capture_output=True, encoding="utf-8", errors="replace")
                    detail = diagnostics(proc)
                    self.assertEqual(proc.returncode, expected, detail)
                    calls, summary = root / "calls", root / "summary"
                    self.assertTrue(calls.is_file(), f"Missing calls: {detail}")
                    self.assertTrue(summary.is_file(), f"Missing summary: {detail}")
                    self.assertEqual(calls.read_text(encoding="utf-8").splitlines(),
                                     ["git ls-remote origin refs/heads/main"], detail)
                    self.assertIn("Stage=live-main", summary.read_text(encoding="utf-8"), detail)

    def test_reuse_repeats_release_flags_and_changes_one_translation_unit(self):
        reuse = self.job("validate-reuse")
        release = reuse.split("if [[ $PRESET == windows-mingw-release ]]; then")[1].split("else")[0]
        self.assertIn('cmake --preset "$PRESET" -DVEHICLE_SIL_WARNINGS_AS_ERRORS=ON '
                      '-DVEHICLE_SIL_BATCH_UNIT_TESTS=ON', release)
        for token in ("same-sha one-tu-change", "ccache -z", "ccache -s", "--clean-first",
                      "GITHUB_STEP_SUMMARY", "needs.resolve.outputs.action == 'validate'",
                      "[[maybe_unused]] static constexpr int kMsys2ReuseProbe", ">> tools/launch/main.cpp",
                      "trap 'git restore --worktree -- tools/launch/main.cpp' EXIT"):
            self.assertIn(token, reuse)

    def test_reruns_use_each_producers_artifact_name(self):
        for profile in ci.PROFILES:
            self.assertIn(f"{profile}: ${{{{ steps.artifact.outputs.{profile} }}}}", self.job("prepare"))
            for consumer in ("compare", "publish"):
                self.assertIn(f"needs.prepare.outputs.{profile} ", self.job(consumer))
            self.assertIn(f"needs.verify.outputs.{profile} ", self.job("seed"))
        self.assertIn("outputs: *artifact-names", self.job("verify"))
        self.assertIn("needs.prepare.outputs[matrix.profile]", self.job("verify"))
        self.assertIn("- *candidate", self.job("validate-reuse"))
        self.assertIn("needs.verify.outputs[matrix.profile]", self.job("validate-reuse"))
        for step in WORKFLOW.split("uses: actions/download-artifact@")[1:]:
            download = step.split("\n      - ", 1)[0]
            self.assertNotIn("github.run_attempt", download)
            self.assertIn("name: ${{ needs.", download)

    def test_pinned_actions_no_fallback_and_build_proofs(self):
        for text in (WORKFLOW, ENV, VERIFY):
            for line in text.splitlines():
                if "uses:" in line and "uses: ./" not in line:
                    self.assertRegex(line, r"uses: \S+@[a-f0-9]{40} # v\d+\.\d+\.\d+$")
        self.assertEqual(ENV.count("msys2/setup-msys2@"), 1)
        self.assertIn("if: inputs.source == 'cache' && steps.restore.outputs.cache-hit != 'true'\n"
                      "      uses: msys2/setup-msys2@", ENV)
        self.assertNotIn("latest", ENV)
        self.assertNotIn("--no-werror", VERIFY)
        self.assertNotIn("github.token", ENV)
        self.assertIn("GH_TOKEN: ${{ inputs.registry-token }}", ENV)
        self.assertIn("if ($attempt -gt 1 -and $env:GH_TOKEN)", ENV)
        self.assertIn("oras pull -o $dest $env:OCI_REF", ENV)
        self.assertNotIn("continue-on-error", ENV + WORKFLOW)
        for token in ("@sha256:[a-f0-9]{64}", "oras pull", "throw \"Cannot pull", "verify-archive",
                      "pacman -Q", "--expected-packages-hash", "inputs.save-cache == 'true'"):
            self.assertIn(token, ENV)
        self.assertLess(ENV.index("verify-archive"), ENV.index("-xf"))
        for path in ("dev", "etc/mtab", "home", "tmp", "var/cache/pacman/pkg"):
            self.assertIn("--exclude=msys64/" + path, self.job("prepare"))
        for text in (ENV, self.job("prepare")):
            self.assertIn('inventory="$(cygpath -u "$RUNNER_TEMP")/installed.txt"', text)
            self.assertNotIn("> installed.txt", text)
        self.assertIn(r"Git\usr\bin\zstd.exe", ENV)
        self.assertIn("steps.archive.outputs.zstd_dir", ENV)
        for token in ("startup rechecked", "extra+=(--no-build)", "mingw_runtime_dlls_standalone",
                      "shared: [^)]+", "copy_dlls_script", "--no-tests=error", "System32",
                      "version --json", "control-server"):
            self.assertIn(token, VERIFY)


if __name__ == "__main__":
    unittest.main()
