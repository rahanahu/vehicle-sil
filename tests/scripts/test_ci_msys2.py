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
import unittest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import ci_msys2 as ci

WORKFLOW = (ROOT / ".github/workflows/msys2-weekly.yml").read_text(encoding="utf-8")
ENV = (ROOT / ".github/actions/msys2-env/action.yml").read_text(encoding="utf-8")
VERIFY = (ROOT / ".github/actions/windows-verify/action.yml").read_text(encoding="utf-8")
RAW = "gcc 16.2.0-9\nheaders 1:2.3-4\n"
D1 = "sha256:" + "1" * 64
D2 = "sha256:" + "2" * 64
PAIR = {p: dict(digest="sha256:" + ci.sha(p), archive_sha256=ci.sha("archive-" + p),
                packages_hash=ci.sha("packages-" + p)) for p in ci.PROFILES}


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
        fields = dict(line.split("=", 1) for line in output.read_text().splitlines())
        self.assertEqual(fields, {k: v if isinstance(v, str) else ci.encode(v) for k, v in result.items()})
        return result

    def test_initial_settings_and_package_contract(self):
        config = self.cli("read-config")
        self.assertIs(config["schedule_enabled"], False)
        self.assertIs(config["publish_enabled"], False)
        self.assertEqual(config["ci_source"], "cache")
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
                         ("retention_count", -1), ("cache_headroom_bytes", 2**40)):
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
        for path in ("../file", "msys64/../file", "msys64/.. /file", "/msys64/file", "C:/file",
                     r"msys64\..\file", "msys64/usr/x:stream", "msys64/.GIT/config", "msys64/home/a",
                     "msys64/var/cache/pacman/pkg/foo", "msys64/root/.netrc", "msys64/etc/pacman.d/gnupg/a",
                     "msys64/etc/.ssh/private", "msys64/.git-credentials", "msys64/.aws/config"):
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

    def test_cache_limits_and_coordination(self):
        caches = [{"total_count": 2, "actions_caches": [dict(id=i, size_in_bytes=4 * 2**30)]}
                  for i in (11, 12)]
        usage = dict(active_caches_count=2, active_caches_size_in_bytes=8 * 2**30)
        idle = dict(total_count=0, workflow_runs=[])
        busy = dict(total_count=1, workflow_runs=[{"id": 1}])
        enabled = {**self.config, "publish_enabled": True}
        cap = 2**29
        self.assertTrue(ci.check_cache_budget(caches, usage, cap, self.config)["allow_seed"])
        self.assertTrue(ci.check_cache_budget(caches, usage, cap, enabled,
                                              in_progress=idle, queued=idle)["allow_seed"])
        empty = {"total_count": 0, "actions_caches": []}
        unused = dict(active_caches_count=0, active_caches_size_in_bytes=0)
        measured = ci.check_cache_budget(empty, unused, 1_500_000_000, enabled, in_progress=idle, queued=idle)
        self.assertTrue(measured["allow_seed"])
        self.assertEqual(measured["projected_bytes"], 1_500_000_000)
        for amount in (cap + 1, 1_300_000_000, 3 * 2**30, -1, True):
            self.assertFalse(ci.check_cache_budget(caches, usage, amount, self.config)["allow_seed"])
        for pages in ([], caches[:1], caches[:1] * 2, [None], [{}]):
            self.assertFalse(ci.check_cache_budget(pages, usage, 1, self.config)["allow_seed"])
        for u in ({}, {**usage, "active_caches_size_in_bytes": 0}, {**usage, "active_caches_count": 1}):
            self.assertFalse(ci.check_cache_budget(caches, u, 1, self.config)["allow_seed"])
        for a, b in ((None, idle), (idle, {}), (busy, idle), (idle, busy), (idle, {**busy, "workflow_runs": []})):
            self.assertFalse(ci.check_cache_budget(caches, usage, 1, enabled, in_progress=a, queued=b)["allow_seed"])
        args = ["check-cache-budget", "--caches", self.write("pages", caches),
                "--usage", self.write("usage", usage), "--candidate-bytes", str(cap)]
        self.assertTrue(self.cli(*args)["allow_seed"])
        self.assertFalse(self.cli("--config", self.write("config", enabled), *args)["allow_seed"])
        self.write("usage", b"{")
        self.assertFalse(self.cli(*args)["allow_seed"])

    def test_guard_rejects_invalid_pair_stale_rerun_and_conflicting_candidate(self):
        first = ci.build_channel_manifest(None, "", PAIR, 1, run(10), 3, bootstrap=True)
        second = ci.build_channel_manifest(first, D1, PAIR, 2, run(11), 3)
        with self.assertRaises(ValueError):
            ci.build_channel_manifest(first, D1, PAIR, 2, {**run(9), "run_attempt": 4}, 3)
        ci.validate_publish_guard(first, D1, D1, 10, second)
        for live, digest, seq in ((None, D1, 10), (first, D2, 10), (first, D1, 9), (second, D2, 11)):
            with self.assertRaises(ValueError):
                ci.validate_publish_guard(live, digest, D1, seq, second)
        for patch in ({"sequence": 10}, {"run_number": 9}, {"env_id": "wrong"}, {"history": []},
                      {"profiles": {"control": PAIR["control"]}}, {"run_attempt": True}):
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
                raw = subprocess.check_output(["skopeo", "inspect", "--raw", f"oci:{self.root}:current"])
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
        publish = self.job("publish")
        for token in ("packages: write", "github.ref == 'refs/heads/main'",
                      "github.repository == 'rahanahu/vehicle-sil'", "publish_enabled == 'true'",
                      "schedule_enabled == 'true'", "action != 'validate'", "!cancelled()",
                      "needs.verify.result == 'success'", "needs.verify-seed.result == 'success'"):
            self.assertIn(token, publish)
        self.assertEqual(WORKFLOW.count("oras tag "), 1)
        self.assertLess(publish.index("cmp channel.json"), publish.index("validate-publish-guard"))
        self.assertLess(publish.index("validate-publish-guard"), publish.index("oras tag "))
        seed = self.job("seed")
        for token in ("publish_enabled == 'true'", "needs.verify.result == 'success'", "actions: read",
                      "queued in_progress", "ci.yml/runs?branch=main", "--candidate-bytes", "--paginate --slurp"):
            self.assertIn(token, seed)
        self.assertLess(seed.index("allow_seed != 'true'"), seed.index("actions/cache/save@"))
        self.assertIn("fail-on-cache-miss: true", self.job("verify-seed"))
        self.assertIn('[[ $HIT == true', self.job("verify-seed"))
        self.assertIn('.ref == "refs/heads/main"', self.job("verify-seed"))
        self.assertIn("needs.compare.outputs.needs_update == 'true'", self.job("verify"))
        for token in ("same-sha one-line-comment", "ccache -z", "ccache -s", "--clean-first",
                      "GITHUB_STEP_SUMMARY", "needs.resolve.outputs.action == 'validate'"):
            self.assertIn(token, self.job("validate-reuse"))

    def test_pinned_actions_no_fallback_and_build_proofs(self):
        for text in (WORKFLOW, ENV, VERIFY):
            for line in text.splitlines():
                if "uses:" in line and "uses: ./" not in line:
                    self.assertRegex(line, r"uses: \S+@[a-f0-9]{40} # v\d+\.\d+\.\d+$")
        self.assertEqual(ENV.count("msys2/setup-msys2@"), 1)
        self.assertIn("if: inputs.source == 'cache' && steps.restore.outputs.cache-hit != 'true'\n"
                      "      uses: msys2/setup-msys2@", ENV)
        self.assertNotIn("latest", ENV)
        self.assertNotIn("continue-on-error", ENV + WORKFLOW)
        for token in ("@sha256:[a-f0-9]{64}", "oras pull", "throw \"Cannot pull", "verify-archive",
                      "pacman -Q", "--expected-packages-hash", "inputs.save-cache == 'true'"):
            self.assertIn(token, ENV)
        self.assertLess(ENV.index("verify-archive"), ENV.index("-xf"))
        for token in ("startup rechecked", "extra+=(--no-build)", "mingw_runtime_dlls_standalone",
                      "shared: [^)]+", "copy_dlls_script", "--no-tests=error", "System32",
                      "version --json", "control-server"):
            self.assertIn(token, VERIFY)


if __name__ == "__main__":
    unittest.main()
