"""Offline regression tests for MSYS2 repo-lockfile pinning and adoption gates."""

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
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import ci_msys2 as ci

WORKFLOW = (ROOT / ".github/workflows/msys2-weekly.yml").read_text(encoding="utf-8")
CI_WORKFLOW = (ROOT / ".github/workflows/ci.yml").read_text(encoding="utf-8")
ENV = (ROOT / ".github/actions/msys2-env/action.yml").read_text(encoding="utf-8")
VERIFY = (ROOT / ".github/actions/windows-verify/action.yml").read_text(encoding="utf-8")

SHA_A = "a" * 40
SHA_B = "b" * 40
BASE_VER = "20260120"
BASE_SHA = "1" * 64
BASE_SHA_2 = "2" * 64
RAW_BASE = "bash 5.2.037-1\ngettext 0.22.5-1\nlibasprintf 0.22.5-1\nmsys2-runtime 3.5.4-1\npacman 6.1.0-5\n"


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


def make_pkg(name, version, repo, *, content=None):
    filename = f"{name}-{version}-x86_64.pkg.tar.zst"
    data = content if content is not None else f"pkg:{name}:{version}".encode()
    digest = hashlib.sha256(data).hexdigest()
    url = ci.build_package_url(repo, filename)
    return {
        "name": name,
        "version": version,
        "repo": repo,
        "filename": filename,
        "url": url,
        "sig_url": url + ".sig",
        "sha256": digest,
    }


def make_profile_data(profile, raw_inventory, packages, removed=(), *, base_sha=BASE_SHA, recipe=2):
    packages_sorted = sorted(packages, key=lambda p: (p["repo"], p["name"]))
    removed_sorted = sorted(set(removed))
    packages_hash = ci.sha(ci.encode(ci.normalize_packages(raw_inventory, profile, recipe)))
    data = {
        "packages_hash": packages_hash,
        "removed_base_packages": removed_sorted,
        "packages": packages_sorted,
    }
    data["lock_hash"] = ci.compute_profile_lock_hash(profile, data, base_sha, recipe)
    return data


def make_lock(seq=1, *, base_ver=BASE_VER, base_sha=BASE_SHA, recipe=2, source_sha=SHA_A,
              rel_extra="", ctrl_extra="", published_at="2026-12-30T00:00:00Z"):
    base = ci.build_base_entry(base_ver, base_sha)
    rel_inv = (
        f"bash 5.2.037-2\nmingw-w64-ucrt-x86_64-gcc 15.1.0-1\n"
        f"mingw-w64-ucrt-x86_64-python-jsonschema 4.23.0-1\nmsys2-runtime 3.5.4-1\npacman 6.1.0-5\n{rel_extra}"
    )
    ctrl_inv = (
        f"bash 5.2.037-2\nmingw-w64-ucrt-x86_64-gcc 15.1.0-1\n"
        f"mingw-w64-ucrt-x86_64-grpc 1.71.0-1\nmsys2-runtime 3.5.4-1\npacman 6.1.0-5\n{ctrl_extra}"
    )
    rel_pkgs = [
        make_pkg("bash", "5.2.037-2", "msys"),
        make_pkg("mingw-w64-ucrt-x86_64-gcc", "15.1.0-1", "ucrt64"),
        make_pkg("mingw-w64-ucrt-x86_64-python-jsonschema", "4.23.0-1", "ucrt64"),
    ]
    ctrl_pkgs = [
        make_pkg("bash", "5.2.037-2", "msys"),
        make_pkg("mingw-w64-ucrt-x86_64-gcc", "15.1.0-1", "ucrt64"),
        make_pkg("mingw-w64-ucrt-x86_64-grpc", "1.71.0-1", "ucrt64"),
    ]
    profiles = {
        "release": make_profile_data("release", rel_inv, rel_pkgs, ["gettext", "libasprintf"],
                                     base_sha=base_sha, recipe=recipe),
        "control": make_profile_data("control", ctrl_inv, ctrl_pkgs, ["gettext", "libasprintf"],
                                     base_sha=base_sha, recipe=recipe),
    }
    env_id = ci.compute_env_id({p: profiles[p]["lock_hash"] for p in ci.PROFILES}, recipe)
    lock = {
        "schema": 1,
        "sequence": seq,
        "generation_id": f"lock-{seq}-{env_id[:12]}",
        "published_at": published_at,
        "source_sha": source_sha,
        "recipe_version": recipe,
        "env_id": env_id,
        "base": base,
        "profiles": profiles,
    }
    return ci.validate_lock(lock)


def make_candidate(profile, lock):
    return ci.validate_profile_candidate({
        "schema": 1,
        "profile": profile,
        "recipe_version": lock["recipe_version"],
        "base": lock["base"],
        "data": lock["profiles"][profile],
    }, expected_profile=profile)


def make_sync_db(path, entries):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as tf:
        for e in entries:
            desc = (
                f"%FILENAME%\n{e['filename']}\n\n"
                f"%NAME%\n{e['name']}\n\n"
                f"%VERSION%\n{e['version']}\n\n"
                f"%SHA256SUM%\n{e['sha256']}\n\n"
                f"%PGPSIG%\n{e.get('pgpsig', 'iQEzBAABCAAdFiEEFAKE')}\n"
            ).encode("utf-8")
            info = tarfile.TarInfo(f"{e['name']}-{e['version']}/desc")
            info.size = len(desc)
            tf.addfile(info, io.BytesIO(desc))
    Path(path).write_bytes(buf.getvalue())


def make_base_tar(path, pacman_conf="[options]\nArchitecture = auto\nLocalFileSigLevel = Optional\n"):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as tf:
        for rel, data in (
            ("msys64/etc/pacman.conf", pacman_conf.encode("utf-8")),
            ("msys64/usr/bin/bash", b"#!/bin/sh\n"),
            ("msys64/usr/bin/bash.exe", b"MZ"),
            ("msys64/var/cache/pacman/pkg/leftover.pkg.tar.zst", b"old"),
            ("msys64/etc/pacman.d/gnupg/pubring.gpg", b"gpg"),
        ):
            info = tarfile.TarInfo(rel)
            info.size = len(data)
            tf.addfile(info, io.BytesIO(data))
    raw = buf.getvalue()
    Path(path).write_bytes(raw)
    return hashlib.sha256(raw).hexdigest()


class OfflineLockfileTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.config = ci.read_config()

    def write(self, name, value):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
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
            return None
        self.assertEqual(proc.returncode, 0, proc.stderr)
        result = json.loads(proc.stdout)
        fields = dict(line.split("=", 1) for line in output.read_text(encoding="utf-8").splitlines())
        self.assertEqual(fields, {k: v if isinstance(v, str) else ci.encode(v) for k, v in result.items()})
        return result

    def test_initial_settings_and_package_contract(self):
        config = self.cli("read-config")
        self.assertIs(config["schedule_enabled"], False)
        self.assertIs(config["publish_enabled"], True)
        self.assertEqual(config["ci_source"], "lockfile")
        self.assertEqual(config["lock_branch"], "ci-data/msys2-lock")
        self.assertEqual(config["retention_count"], 3)
        self.assertEqual(config["recipe_version"], 2)
        self.assertEqual(config["repo_base_url"], "https://repo.msys2.org")
        self.assertEqual(config["base_installer_fallback_base_url"],
                         "https://github.com/msys2/msys2-installer/releases/download")
        self.assertEqual(config["cache_limit_bytes"], 10_000_000_000)
        self.assertEqual(config["cache_headroom_bytes"], 200_000_000)
        self.assertEqual(config["release_pkg_hash"], "799b0a974204")
        self.assertEqual(config["control_pkg_hash"], "434bfe660160")
        self.assertNotIn("registry", config)
        self.assertNotIn("channel_tag", config)
        self.assertNotIn("weekly_seed_cap_bytes", config)
        self.assertNotIn("grpc", config["release_packages"])
        self.assertNotIn("jsonschema", config["control_packages"])

        combined = copy.deepcopy(self.config)
        combined["profiles"]["release"]["packages"].append("mingw-w64-ucrt-x86_64-grpc")
        with self.assertRaises(ValueError):
            ci.read_config(self.write("combined.json", combined))
        for key, bad in (
            ("schema", True), ("recipe_version", 0), ("schedule_enabled", 1),
            ("publish_enabled", "false"), ("ci_source", "ghcr"), ("ci_source", "latest"),
            ("lock_branch", "main"), ("repo_base_url", "https://mirror.msys2.org"),
            ("base_installer_fallback_base_url", "https://evil.example/dl"),
            ("retention_count", 1), ("retention_count", -1),
            ("cache_headroom_bytes", 199_999_999), ("cache_limit_bytes", 10 * 2**30),
        ):
            with self.subTest(key=key, bad=bad), self.assertRaises(ValueError):
                ci.read_config(self.write("bad.json", {**self.config, key: bad}))
        with self.assertRaises(ValueError):
            ci.read_config(self.write("extra.json", {**self.config, "registry": "ghcr.io/x/y"}))

    def test_url_allowlist_encoding_sig_and_lock_validation(self):
        # Special characters like '+' and '~' must encode/decode cleanly.
        special_name = "mingw-w64-ucrt-x86_64-libsigc++"
        special_ver = "3.6.0~rc1+git-1"
        special_fn = f"{special_name}-{special_ver}-any.pkg.tar.zst"
        url = ci.build_package_url("ucrt64", special_fn)
        self.assertIn("%2B%2B", url)
        self.assertIn("~rc1", url)
        ci.validate_package_url(url, "ucrt64", special_fn)

        for bad_url in (
            "http://repo.msys2.org/mingw/ucrt64/" + special_fn,
            "https://mirror.msys2.org/mingw/ucrt64/" + special_fn,
            "https://repo.msys2.org/mingw/ucrt64/" + special_fn + "?token=1",
            "https://repo.msys2.org/mingw/ucrt64/" + special_fn + "#frag",
            "https://repo.msys2.org/mingw/ucrt64/../msys/x86_64/" + special_fn,
            "https://repo.msys2.org/mingw/ucrt64/%2e%2e/" + special_fn,
            "https://repo.msys2.org/mingw/ucrt64/sub%2f" + special_fn,
            "https://repo.msys2.org/mingw/ucrt64/" + special_fn + "\n",
            "https://user@repo.msys2.org/mingw/ucrt64/" + special_fn,
            "https://repo.msys2.org:443/mingw/ucrt64/" + special_fn,
            "https://repo.msys2.org/msys/x86_64/" + special_fn,
        ):
            with self.subTest(bad_url=bad_url), self.assertRaises(ValueError):
                ci.validate_package_url(bad_url, "ucrt64", special_fn)

        lock = make_lock(1)
        out = self.cli("read-lock", "--lock", self.write("lock.json", lock))
        self.assertEqual(out["env_id"], lock["env_id"])
        self.assertEqual(out["release_cache_key"], f"msys64-ucrt64-lock-v1-release-{lock['profiles']['release']['lock_hash']}")
        self.assertEqual(out["control_cache_key"], f"msys64-ucrt64-lock-v1-control-{lock['profiles']['control']['lock_hash']}")

        # Default read-lock/validate-lock enforces configured recipe_version (2); historical recipe requires explicit opt-in.
        self.cli("read-lock", "--lock", self.root / "lock.json", "--expected-recipe-version", "2")
        self.cli("read-lock", "--lock", self.root / "lock.json", "--expected-recipe-version", "99", fails=True)
        old_recipe_lock = make_lock(1, recipe=1)
        old_path = self.write("old-recipe-lock.json", old_recipe_lock)
        self.cli("read-lock", "--lock", old_path, fails=True)
        self.cli("read-lock", "--lock", old_path, "--expected-recipe-version", "1", fails=True)
        self.cli("validate-lock", "--lock", old_path, "--expected-recipe-version", "1", fails=True)
        old_out = self.cli("read-lock", "--lock", old_path, "--allow-historical-recipe")
        self.assertEqual(old_out["recipe_version"], 1)
        self.assertEqual(old_out["env_id"], old_recipe_lock["env_id"])
        pinned_old = self.cli("read-lock", "--lock", old_path, "--allow-historical-recipe",
                              "--expected-recipe-version", "1")
        self.assertEqual(pinned_old["recipe_version"], 1)
        self.assertEqual(pinned_old["env_id"], old_recipe_lock["env_id"])
        self.cli("validate-lock", "--lock", old_path, "--allow-historical-recipe",
                 "--expected-recipe-version", "1")
        self.cli("read-lock", "--lock", old_path, "--allow-historical-recipe",
                 "--expected-recipe-version", "99", fails=True)

        # Bad sig_url, bad sha256, bad base URL, missing control profile all fail closed.
        bad_sig = copy.deepcopy(lock)
        bad_sig["profiles"]["release"]["packages"][0]["sig_url"] = "https://repo.msys2.org/msys/x86_64/other.sig"
        with self.assertRaises(ValueError):
            ci.validate_lock(bad_sig)

        bad_sha = copy.deepcopy(lock)
        bad_sha["profiles"]["release"]["packages"][0]["sha256"] = "not-a-sha"
        with self.assertRaises(ValueError):
            ci.validate_lock(bad_sha)

        bad_base = copy.deepcopy(lock)
        bad_base["base"]["fallback_url"] = "https://evil.example/msys2-base-x86_64-20260120.tar.zst"
        with self.assertRaises(ValueError):
            ci.validate_lock(bad_base)

        missing_ctrl = copy.deepcopy(lock)
        del missing_ctrl["profiles"]["control"]
        with self.assertRaises(ValueError):
            ci.validate_lock(missing_ctrl)

    def test_resolve_latest_base_fetches_sha256_from_github_releases_fallback(self):
        # Production repo.msys2.org/distrib/x86_64/ hosts .tar.zst and .sig only (zero .sha256 sidecars).
        index_html = textwrap.dedent("""\
            <html><body>
            <a href="msys2-base-x86_64-20260927.tar.zst">msys2-base-x86_64-20260927.tar.zst</a>
            <a href="msys2-base-x86_64-20260927.tar.zst.sig">msys2-base-x86_64-20260927.tar.zst.sig</a>
            <a href="msys2-base-x86_64-20261216.tar.zst">msys2-base-x86_64-20261216.tar.zst</a>
            <a href="msys2-base-x86_64-20261216.tar.zst.sig">msys2-base-x86_64-20261216.tar.zst.sig</a>
            </body></html>
        """).encode("utf-8")
        digest = "a" * 64
        filename = "msys2-base-x86_64-20261216.tar.zst"
        expected_sha_url = (
            f"{ci.BASE_FALLBACK_URL}/2026-12-16/{filename}.sha256"
        )
        seen_urls = []

        class FakeResp(io.BytesIO):
            status = 200
            def __enter__(self):
                return self
            def __exit__(self, *a):
                self.close()

        def make_opener(sha_body):
            def opener(req, timeout=60):
                url = req.full_url
                seen_urls.append(url)
                if url == f"{ci.REPO_BASE_URL}/distrib/x86_64/":
                    return FakeResp(index_html)
                if url == expected_sha_url:
                    return FakeResp(sha_body)
                raise OSError(f"unexpected URL {url}")
            return opener

        with mock.patch.object(ci.time, "sleep"):
            entry = ci.resolve_latest_base(opener=make_opener(f"{digest}  {filename}\n".encode("utf-8")))
        self.assertEqual(seen_urls, [f"{ci.REPO_BASE_URL}/distrib/x86_64/", expected_sha_url])
        self.assertEqual(entry["version"], "20261216")
        self.assertEqual(entry["filename"], filename)
        self.assertEqual(entry["url"], f"{ci.REPO_BASE_URL}/distrib/x86_64/{filename}")
        self.assertEqual(entry["fallback_url"], f"{ci.BASE_FALLBACK_URL}/2026-12-16/{filename}")
        self.assertEqual(entry["sha256"], digest)

        # Missing filename, wrong filename, uppercase hex, or disallowed fallback base must fail closed.
        for bad_body in (
            f"{digest}\n".encode("utf-8"),
            f"{digest}  msys2-base-x86_64-20260927.tar.zst\n".encode("utf-8"),
            f"{'A' * 64}  {filename}\n".encode("utf-8"),
            b"not-a-checksum\n",
        ):
            with self.subTest(bad_body=bad_body), mock.patch.object(ci.time, "sleep"), \
                    self.assertRaises(ValueError):
                ci.resolve_latest_base(opener=make_opener(bad_body))
        with self.assertRaises(ValueError):
            ci.resolve_latest_base(fallback_base_url="https://github.com/evil/repo/releases/download",
                                   opener=make_opener(b""))

    def test_pin_mirrorlists_rewrites_mirrorlist_mingw_and_removes_all_third_party_mirrors(self):
        msys_root = self.root / "msys64"
        pacman_d = msys_root / "etc/pacman.d"
        pacman_d.mkdir(parents=True)
        (msys_root / "etc/pacman.conf").write_text(
            "[ucrt64]\nInclude = /etc/pacman.d/mirrorlist.mingw\n"
            "[msys]\nInclude = /etc/pacman.d/mirrorlist.msys\n",
            encoding="utf-8",
        )
        dirty = (
            "Server = https://mirror.msys2.org/mingw/$repo/\n"
            "Server = https://fastmirror.example/msys2/mingw/$repo/\n"
        )
        for name in ("mirrorlist.mingw", "mirrorlist.msys", "mirrorlist.ucrt64",
                     "mirrorlist.clang32", "mirrorlist.extra"):
            (pacman_d / name).write_text(dirty, encoding="utf-8")

        ci.pin_mirrorlists(msys_root)

        self.assertEqual((pacman_d / "mirrorlist.mingw").read_text(encoding="utf-8"),
                         "Server = https://repo.msys2.org/mingw/$repo/\n")
        self.assertEqual((pacman_d / "mirrorlist.msys").read_text(encoding="utf-8"),
                         "Server = https://repo.msys2.org/msys/$arch/\n")
        for mf in sorted(pacman_d.glob("mirrorlist*")):
            text = mf.read_text(encoding="utf-8")
            self.assertNotIn("mirror.msys2.org", text, mf.name)
            self.assertNotIn("fastmirror.example", text, mf.name)
            self.assertTrue(text.startswith("Server = https://repo.msys2.org/"), mf.name)

    def test_install_lock_kills_gpg_and_msys_before_cleanup_even_without_core_pkgs(self):
        base_tar = self.root / "base-nocore.tar"
        base_sha = make_base_tar(base_tar)
        base = ci.build_base_entry(BASE_VER, base_sha)

        p_gcc = make_pkg("mingw-w64-ucrt-x86_64-gcc", "15.1.0-1", "ucrt64", content=b"gcc-only")
        p_grpc = make_pkg("mingw-w64-ucrt-x86_64-grpc", "1.71.0-1", "ucrt64", content=b"grpc-only")
        rel_inv = "bash 5.2.037-1\nmingw-w64-ucrt-x86_64-gcc 15.1.0-1\nmsys2-runtime 3.5.4-1\npacman 6.1.0-5\n"
        ctrl_inv = "bash 5.2.037-1\nmingw-w64-ucrt-x86_64-grpc 1.71.0-1\nmsys2-runtime 3.5.4-1\npacman 6.1.0-5\n"
        profiles = {
            "release": make_profile_data("release", rel_inv, [p_gcc], (), base_sha=base_sha, recipe=2),
            "control": make_profile_data("control", ctrl_inv, [p_grpc], (), base_sha=base_sha, recipe=2),
        }
        env_id = ci.compute_env_id({p: profiles[p]["lock_hash"] for p in ci.PROFILES}, 2)
        lock = ci.validate_lock({
            "schema": 1, "sequence": 1, "generation_id": f"lock-1-{env_id[:12]}",
            "published_at": "2026-12-30T00:00:00Z", "source_sha": SHA_A, "recipe_version": 2,
            "env_id": env_id, "base": base, "profiles": profiles,
        })

        blobs = {
            base["url"]: base_tar.read_bytes(),
            p_gcc["url"]: b"gcc-only",
            p_gcc["sig_url"]: b"sig-gcc",
        }

        class FakeResp(io.BytesIO):
            status = 200
            def __enter__(self):
                return self
            def __exit__(self, *a):
                self.close()

        def fake_opener(req, timeout=60):
            return FakeResp(blobs[req.full_url])

        events = []

        def fake_runner(cmd, **kwargs):
            if cmd[0] == "taskkill":
                events.append("taskkill")
                return subprocess.CompletedProcess(cmd, 0, "", "")
            script = cmd[-1]
            events.append(script)
            if script == "pacman -Q":
                return subprocess.CompletedProcess(cmd, 0, rel_inv, "")
            if "gpgconf" in script:
                # Best-effort: even non-zero gpgconf exit must not abort install_lock.
                return subprocess.CompletedProcess(cmd, 1, "", "no daemon")
            return subprocess.CompletedProcess(cmd, 0, "", "")

        real_clean = ci._clean_msys_caches

        def spy_clean(msys_root):
            events.append("clean")
            return real_clean(msys_root)

        dest = self.root / "inst-nocore" / "msys64"
        with mock.patch.object(ci.time, "sleep"), mock.patch.object(ci, "_is_windows", return_value=True), \
                mock.patch.object(ci, "_to_msys_path", side_effect=lambda p: str(Path(p).resolve())), \
                mock.patch.object(ci, "_clean_msys_caches", side_effect=spy_clean):
            res = ci.install_lock(lock, "release", dest, opener=fake_opener, runner=fake_runner, max_workers=1)
        self.assertTrue(res["installed"])
        gpg_idx = events.index("gpgconf --homedir /etc/pacman.d/gnupg --kill all")
        kill_idx = events.index("taskkill")
        clean_idx = events.index("clean")
        self.assertLess(gpg_idx, kill_idx)
        self.assertLess(kill_idx, clean_idx)

        # _clean_msys_caches retries transient PermissionError and fails cleanly if persistently locked.
        retry_root = self.root / "retry-msys64"
        (retry_root / "etc/pacman.d/gnupg").mkdir(parents=True)
        (retry_root / "etc/pacman.d/gnupg/pubring.gpg").write_bytes(b"gpg")
        calls = {"n": 0}
        real_rmtree = ci.shutil.rmtree

        def flaky_rmtree(path):
            calls["n"] += 1
            if calls["n"] < 3:
                raise PermissionError("locked by gpg-agent")
            return real_rmtree(path)

        with mock.patch.object(ci.time, "sleep"), mock.patch.object(ci.shutil, "rmtree", side_effect=flaky_rmtree):
            ci._clean_msys_caches(retry_root, retries=5, delay=0.01)
        self.assertEqual(calls["n"], 3)
        self.assertFalse((retry_root / "etc/pacman.d/gnupg").exists())

        locked_root = self.root / "locked-msys64"
        (locked_root / "etc/pacman.d/gnupg").mkdir(parents=True)
        with mock.patch.object(ci.time, "sleep"), \
                mock.patch.object(ci.shutil, "rmtree", side_effect=PermissionError("still locked")), \
                self.assertRaisesRegex(OSError, "after 3 attempts"):
            ci._clean_msys_caches(locked_root, retries=3, delay=0.01)

    def test_strict_pacman_conf_forces_local_file_sig_level_required(self):
        orig = textwrap.dedent("""\
            [options]
            HoldPkg = pacman
            SigLevel = Required DatabaseOptional
            LocalFileSigLevel = Optional
            [ucrt64]
            Include = /etc/pacman.d/mirrorlist.ucrt64
        """)
        strict = ci.make_strict_pacman_conf(orig)
        self.assertNotIn("LocalFileSigLevel = Optional", strict)
        self.assertIn("LocalFileSigLevel = Required", strict)
        # Works when LocalFileSigLevel is omitted in [options].
        no_line = "[options]\nArchitecture = auto\n[msys]\nServer = https://repo.msys2.org/msys/x86_64/\n"
        self.assertIn("LocalFileSigLevel = Required", ci.make_strict_pacman_conf(no_line))
        # Rejects missing [options].
        with self.assertRaises(ValueError):
            ci.make_strict_pacman_conf("[msys]\nServer = https://repo.msys2.org/msys/x86_64/\n")

    def test_generate_lock_and_removed_base_packages(self):
        pkg_dir = self.root / "pkg_cache"
        sync_dir = self.root / "sync_db"
        pkg_dir.mkdir()
        sync_dir.mkdir()

        p_bash = make_pkg("bash", "5.2.037-2", "msys", content=b"bash-v2")
        p_gcc = make_pkg("mingw-w64-ucrt-x86_64-gcc", "15.1.0-1", "ucrt64", content=b"gcc-v15")
        (pkg_dir / p_bash["filename"]).write_bytes(b"bash-v2")
        (pkg_dir / (p_bash["filename"] + ".sig")).write_bytes(b"sig-bash")
        (pkg_dir / p_gcc["filename"]).write_bytes(b"gcc-v15")
        (pkg_dir / (p_gcc["filename"] + ".sig")).write_bytes(b"sig-gcc")

        make_sync_db(sync_dir / "msys.db", [p_bash])
        make_sync_db(sync_dir / "ucrt64.db", [p_gcc])

        base_inv = self.write("base-inv.txt", RAW_BASE.encode())
        final_inv = self.write(
            "final-inv.txt",
            b"bash 5.2.037-2\nmingw-w64-ucrt-x86_64-gcc 15.1.0-1\nmsys2-runtime 3.5.4-1\npacman 6.1.0-5\n",
        )
        out_path = self.root / "cand-release.json"
        res = self.cli(
            "generate-lock",
            "--profile", "release",
            "--recipe-version", "2",
            "--base-version", BASE_VER,
            "--base-sha256", BASE_SHA,
            "--base-inventory", str(base_inv),
            "--final-inventory", str(final_inv),
            "--pkg-cache-dir", str(pkg_dir),
            "--sync-db-dir", str(sync_dir),
            "--require-sig-files",
            "--output", str(out_path),
        )
        self.assertEqual(res["package_count"], 2)
        self.assertEqual(res["removed_count"], 2)
        cand = ci.load(out_path)
        self.assertEqual(cand["data"]["removed_base_packages"], ["gettext", "libasprintf"])
        self.assertEqual([p["name"] for p in cand["data"]["packages"]], ["bash", "mingw-w64-ucrt-x86_64-gcc"])

        # Corrupt downloaded package triggers SHA-256 mismatch failure.
        (pkg_dir / p_gcc["filename"]).write_bytes(b"tampered")
        self.cli(
            "generate-lock",
            "--profile", "release",
            "--recipe-version", "2",
            "--base-version", BASE_VER,
            "--base-sha256", BASE_SHA,
            "--base-inventory", str(base_inv),
            "--final-inventory", str(final_inv),
            "--pkg-cache-dir", str(pkg_dir),
            "--sync-db-dir", str(sync_dir),
            "--output", str(out_path),
            fails=True,
        )

    def test_install_lock_two_phase_sig_parity_and_cleanup(self):
        base_tar = self.root / "base.tar"
        base_sha = make_base_tar(base_tar)
        base = ci.build_base_entry(BASE_VER, base_sha)

        p_keyring = make_pkg("msys2-keyring", "1~20260101-1", "msys", content=b"keyring-data")
        p_runtime = make_pkg("msys2-runtime", "3.5.5-1", "msys", content=b"runtime-data")
        p_gcc = make_pkg("mingw-w64-ucrt-x86_64-gcc", "15.1.0-1", "ucrt64", content=b"gcc-data")
        rel_inv = "bash 5.2.037-1\nmingw-w64-ucrt-x86_64-gcc 15.1.0-1\nmsys2-keyring 1~20260101-1\nmsys2-runtime 3.5.5-1\npacman 6.1.0-5\n"
        ctrl_inv = "bash 5.2.037-1\nmingw-w64-ucrt-x86_64-grpc 1.71.0-1\nmsys2-runtime 3.5.5-1\npacman 6.1.0-5\n"
        p_grpc = make_pkg("mingw-w64-ucrt-x86_64-grpc", "1.71.0-1", "ucrt64", content=b"grpc-data")

        profiles = {
            "release": make_profile_data("release", rel_inv, [p_keyring, p_runtime, p_gcc],
                                         ["gettext", "libasprintf"], base_sha=base_sha, recipe=2),
            "control": make_profile_data("control", ctrl_inv, [p_runtime, p_grpc],
                                         ["gettext"], base_sha=base_sha, recipe=2),
        }
        env_id = ci.compute_env_id({p: profiles[p]["lock_hash"] for p in ci.PROFILES}, 2)
        lock = ci.validate_lock({
            "schema": 1, "sequence": 1, "generation_id": f"lock-1-{env_id[:12]}",
            "published_at": "2026-12-30T00:00:00Z", "source_sha": SHA_A, "recipe_version": 2,
            "env_id": env_id, "base": base, "profiles": profiles,
        })

        blobs = {
            base["fallback_url"]: base_tar.read_bytes(),
            p_keyring["url"]: b"keyring-data",
            p_keyring["sig_url"]: b"sig-keyring",
            p_runtime["url"]: b"runtime-data",
            p_runtime["sig_url"]: b"sig-runtime",
            p_gcc["url"]: b"gcc-data",
            p_gcc["sig_url"]: b"sig-gcc",
        }

        class FakeResp(io.BytesIO):
            status = 200
            def __enter__(self):
                return self
            def __exit__(self, *a):
                self.close()

        def fake_opener(req, timeout=60):
            url = req.full_url
            if url == base["url"]:
                raise OSError("primary base temporarily unavailable")
            if url not in blobs:
                raise OSError(f"404 {url}")
            return FakeResp(blobs[url])

        commands = []
        strict_configs_seen = []

        def fake_runner(cmd, **kwargs):
            commands.append((cmd, kwargs.get("env", {}).get("STRICT_CONF")))
            if cmd[0] == "taskkill":
                return subprocess.CompletedProcess(cmd, 0, "", "")
            script = cmd[-1]
            if "pacman -U" in script:
                conf_path = kwargs["env"]["STRICT_CONF"]
                strict_configs_seen.append(Path(conf_path).read_text(encoding="utf-8"))
                return subprocess.CompletedProcess(cmd, 0, "", "")
            if script == "pacman -Qq":
                return subprocess.CompletedProcess(cmd, 0, "bash\ngettext\npacman\n", "")
            if script == "pacman -Q":
                return subprocess.CompletedProcess(cmd, 0, rel_inv, "")
            return subprocess.CompletedProcess(cmd, 0, "", "")

        dest = self.root / "inst" / "msys64"
        with mock.patch.object(ci.time, "sleep"), mock.patch.object(ci, "_is_windows", return_value=True), \
                mock.patch.object(ci, "_to_msys_path", side_effect=lambda p: str(Path(p).resolve())):
            res = ci.install_lock(lock, "release", dest, opener=fake_opener, runner=fake_runner, max_workers=1)
        self.assertTrue(res["installed"])
        self.assertEqual(res["packages_hash"], lock["profiles"]["release"]["packages_hash"])

        # Verify strict two-phase execution order and Windows taskkill.
        scripts = [c[0][-1] if c[0][0] != "taskkill" else "taskkill" for c in commands]
        keyring_idx = next(i for i, s in enumerate(scripts) if "msys2-keyring" in s)
        populate_idx = next(i for i, s in enumerate(scripts) if "pacman-key --populate msys2" in s)
        runtime_idx = next(i for i, s in enumerate(scripts) if "msys2-runtime" in s)
        kill_idx = scripts.index("taskkill")
        remove_idx = next(i for i, s in enumerate(scripts) if "pacman -Rdd --noconfirm 'gettext'" in s)
        rest_idx = next(i for i, s in enumerate(scripts) if "mingw-w64-ucrt-x86_64-gcc" in s)
        self.assertLess(keyring_idx, populate_idx)
        self.assertLess(populate_idx, runtime_idx)
        self.assertLess(runtime_idx, kill_idx)
        self.assertLess(kill_idx, remove_idx)
        self.assertLess(remove_idx, rest_idx)

        # Strict pacman.conf enforced LocalFileSigLevel = Required on every pacman -U.
        self.assertEqual(len(strict_configs_seen), 3)
        for text in strict_configs_seen:
            self.assertIn("LocalFileSigLevel = Required", text)
            self.assertNotIn("LocalFileSigLevel = Optional", text)

        # Caches and gnupg cleaned before returning.
        self.assertEqual(list((dest / "var/cache/pacman/pkg").iterdir()), [])
        self.assertFalse((dest / "etc/pacman.d/gnupg").exists())

        # Post-install pacman -Q mismatch fails closed.
        dest_bad = self.root / "inst-bad" / "msys64"
        def mismatch_runner(cmd, **kwargs):
            if cmd[0] != "taskkill" and cmd[-1] == "pacman -Q":
                return subprocess.CompletedProcess(cmd, 0, rel_inv + "extra-pkg 1.0-1\n", "")
            return fake_runner(cmd, **kwargs)

        with mock.patch.object(ci.time, "sleep"), mock.patch.object(ci, "_is_windows", return_value=True), \
                mock.patch.object(ci, "_to_msys_path", side_effect=lambda p: str(Path(p).resolve())), \
                self.assertRaisesRegex(ValueError, "pacman -Q hash mismatch"):
            ci.install_lock(lock, "release", dest_bad, opener=fake_opener, runner=mismatch_runner, max_workers=1)

        # Corrupt package SHA-256 fails closed before pacman runs.
        dest_sha = self.root / "inst-sha" / "msys64"
        bad_blobs = {**blobs, p_gcc["url"]: b"corrupt-gcc"}
        def bad_opener(req, timeout=60):
            url = req.full_url
            if url == base["url"]:
                raise OSError("skip primary")
            return FakeResp(bad_blobs[url])
        with mock.patch.object(ci.time, "sleep"), \
                mock.patch.object(ci, "_to_msys_path", side_effect=lambda p: str(Path(p).resolve())), \
                self.assertRaisesRegex(ValueError, "SHA-256 mismatch"):
            ci.install_lock(lock, "release", dest_sha, opener=bad_opener, runner=fake_runner, max_workers=1)

    def test_compare_lock_header_only_bump_no_diff_and_fetch_error(self):
        base_lock = make_lock(1)
        rel_cand = self.write("rel.json", make_candidate("release", base_lock))
        ctrl_cand = self.write("ctrl.json", make_candidate("control", base_lock))
        cur_path = self.write("cur.json", base_lock)

        # Bootstrap requires no current lock; fetch-failed always fails.
        self.cli("compare-lock", "--release-candidate", str(rel_cand), "--control-candidate", str(ctrl_cand),
                 "--source-sha", SHA_A, "--bootstrap", "--fetch-failed", fails=True)
        self.cli("compare-lock", "--release-candidate", str(rel_cand), "--control-candidate", str(ctrl_cand),
                 "--source-sha", SHA_A, "--current-lock", str(cur_path), "--fetch-failed", fails=True)
        self.cli("compare-lock", "--release-candidate", str(rel_cand), "--control-candidate", str(ctrl_cand),
                 "--source-sha", SHA_A, "--current-lock", str(cur_path), "--bootstrap", fails=True)
        self.cli("compare-lock", "--release-candidate", str(rel_cand), "--control-candidate", str(ctrl_cand),
                 "--source-sha", SHA_A, fails=True)

        # Identical candidate -> no diff (changed=False).
        out_same = self.cli("compare-lock", "--release-candidate", str(rel_cand), "--control-candidate", str(ctrl_cand),
                            "--current-lock", str(cur_path), "--source-sha", SHA_A)
        self.assertIs(out_same["changed"], False)
        self.assertEqual(out_same["reason"], "unchanged")

        # Validate mode always triggers verify even when unchanged.
        out_val = self.cli("compare-lock", "--release-candidate", str(rel_cand), "--control-candidate", str(ctrl_cand),
                           "--current-lock", str(cur_path), "--source-sha", SHA_A, "--validate")
        self.assertIs(out_val["changed"], True)
        self.assertEqual(out_val["reason"], "validate")

        # Header-only transitive package bump (e.g. headers-git) caught via packages_hash!
        bumped = make_lock(2, rel_extra="mingw-w64-ucrt-x86_64-headers-git 12.0.0.r2-1\n")
        rel_bumped = self.write("rel-bumped.json", make_candidate("release", bumped))
        out_diff = self.cli("compare-lock", "--release-candidate", str(rel_bumped), "--control-candidate", str(ctrl_cand),
                            "--current-lock", str(cur_path), "--source-sha", SHA_A, "--output", str(self.root / "merged.json"))
        self.assertIs(out_diff["changed"], True)
        self.assertIs(out_diff["release_changed"], True)
        self.assertIs(out_diff["control_changed"], False)
        self.assertEqual(out_diff["reason"], "changed")
        self.assertTrue((self.root / "merged.json").is_file())

    def test_adopt_guard_retention_and_rollback(self):
        l1 = make_lock(1, base_sha=BASE_SHA)
        l2_cand = make_lock(2, base_sha=BASE_SHA, rel_extra="mingw-w64-ucrt-x86_64-headers-git 12.0-2\n")
        l3_cand = make_lock(3, base_sha=BASE_SHA_2, rel_extra="mingw-w64-ucrt-x86_64-headers-git 12.0-3\n")
        l4_cand = make_lock(4, base_sha=BASE_SHA_2, rel_extra="mingw-w64-ucrt-x86_64-headers-git 12.0-4\n")

        enabled_cfg = {**self.config, "publish_enabled": True}
        disabled_cfg = {**self.config, "publish_enabled": False}

        g1, h1 = ci.build_adopted_lock(l1, None, None, source_sha=SHA_A, retention_count=3, bootstrap=True)
        # Disabled publish_enabled fails closed in both function and CLI.
        with self.assertRaisesRegex(ValueError, "adoption is disabled"):
            ci.validate_adopt_guard(
                config=disabled_cfg, expected_main_sha=SHA_A, live_main_sha=SHA_A, base_commit="", live_commit="",
                base_sequence=0, live_lock=None, live_history=None,
                candidate_lock=g1, candidate_history=h1, retention_count=3, bootstrap=True,
            )
        g1_path = self.write("g1.json", g1)
        h1_path = self.write("h1.json", h1)
        disabled_cfg_path = self.write("disabled-msys2-ci.json", disabled_cfg)
        enabled_cfg_path = self.write("enabled-msys2-ci.json", enabled_cfg)
        self.cli("--config", str(disabled_cfg_path), "validate-adopt-guard",
                 "--expected-main-sha", SHA_A, "--live-main-sha", SHA_A,
                 "--base-sequence", "0", "--candidate-lock", str(g1_path),
                 "--candidate-history", str(h1_path), "--bootstrap", fails=True)
        allowed = self.cli("--config", str(enabled_cfg_path), "validate-adopt-guard",
                           "--expected-main-sha", SHA_A, "--live-main-sha", SHA_A,
                           "--base-sequence", "0", "--candidate-lock", str(g1_path),
                           "--candidate-history", str(h1_path), "--bootstrap")
        self.assertIs(allowed["adopt_allowed"], True)

        ci.validate_adopt_guard(
            config=enabled_cfg, expected_main_sha=SHA_A, live_main_sha=SHA_A, base_commit="", live_commit="",
            base_sequence=0, live_lock=None, live_history=None,
            candidate_lock=g1, candidate_history=h1, retention_count=3, bootstrap=True,
        )
        # Bootstrap rejected if branch already exists or main is stale.
        with self.assertRaisesRegex(ValueError, "origin/main"):
            ci.validate_adopt_guard(
                config=enabled_cfg, expected_main_sha=SHA_A, live_main_sha=SHA_B, base_commit="", live_commit="",
                base_sequence=0, live_lock=None, live_history=None,
                candidate_lock=g1, candidate_history=h1, retention_count=3, bootstrap=True,
            )
        with self.assertRaisesRegex(ValueError, "absent lock branch"):
            ci.validate_adopt_guard(
                config=enabled_cfg, expected_main_sha=SHA_A, live_main_sha=SHA_A, base_commit="", live_commit=SHA_B,
                base_sequence=0, live_lock=None, live_history=None,
                candidate_lock=g1, candidate_history=h1, retention_count=3, bootstrap=True,
            )

        g2, h2 = ci.build_adopted_lock(l2_cand, g1, h1, source_sha=SHA_A, retention_count=3)
        ci.validate_adopt_guard(
            config=enabled_cfg, expected_main_sha=SHA_A, live_main_sha=SHA_A, base_commit=SHA_A, live_commit=SHA_A,
            base_sequence=1, live_lock=g1, live_history=h1,
            candidate_lock=g2, candidate_history=h2, retention_count=3,
        )
        # Drifted ci-data/msys2-lock commit rejected!
        with self.assertRaisesRegex(ValueError, "drifted"):
            ci.validate_adopt_guard(
                config=enabled_cfg, expected_main_sha=SHA_A, live_main_sha=SHA_A, base_commit=SHA_A, live_commit=SHA_B,
                base_sequence=1, live_lock=g1, live_history=h1,
                candidate_lock=g2, candidate_history=h2, retention_count=3,
            )

        g3, h3 = ci.build_adopted_lock(l3_cand, g2, h2, source_sha=SHA_A, retention_count=3)
        g4, h4 = ci.build_adopted_lock(l4_cand, g3, h3, source_sha=SHA_A, retention_count=3)
        self.assertEqual([g["sequence"] for g in h4["generations"]], [4, 3, 2])

        # Unretained generation (g1) and active generation (g4) are rejected for rollback.
        for bad_target in (g1["generation_id"], g4["generation_id"], "invalid"):
            with self.subTest(bad_target=bad_target), self.assertRaises(ValueError):
                ci.plan_rollback(g4, h4, bad_target, source_sha=SHA_A, retention_count=3)

        # Retained generation (g2) rolls back cleanly with monotonic sequence 5.
        g5, h5 = ci.plan_rollback(g4, h4, g2["generation_id"], source_sha=SHA_A, retention_count=3)
        self.assertEqual(g5["sequence"], 5)
        self.assertEqual(g5["profiles"], g2["profiles"])
        self.assertEqual(g5["base"], g2["base"])
        self.assertEqual([g["sequence"] for g in h5["generations"]], [5, 4, 3])
        ci.validate_adopt_guard(
            config=enabled_cfg, expected_main_sha=SHA_A, live_main_sha=SHA_A, base_commit=SHA_A, live_commit=SHA_A,
            base_sequence=4, live_lock=g4, live_history=h4,
            candidate_lock=g5, candidate_history=h5, retention_count=3,
        )

    def test_fetch_lock_from_git_distinguishes_absent_vs_error_and_reads_real_branch(self):
        # Network/git error fails closed (never returns None).
        def fail_runner(cmd, **kwargs):
            return subprocess.CompletedProcess(cmd, 128, "", "fatal: unable to access")
        with self.assertRaisesRegex(ValueError, "git ls-remote failed"):
            ci.fetch_lock_from_git(runner=fail_runner)

        # Confirmed empty ls-remote (rc=0, empty stdout) returns (None, None, None).
        def empty_runner(cmd, **kwargs):
            return subprocess.CompletedProcess(cmd, 0, "", "")
        self.assertEqual(ci.fetch_lock_from_git(runner=empty_runner), (None, None, None))

        # Real local git repository round-trip on orphan branch ci-data/msys2-lock.
        bare = self.root / "remote.git"
        work = self.root / "work"
        subprocess.run(["git", "init", "--bare", "-q", str(bare)], check=True)
        subprocess.run(["git", "init", "-q", str(work)], check=True)
        git_env = {
            **os.environ,
            "GIT_AUTHOR_NAME": "test", "GIT_AUTHOR_EMAIL": "t@example.com",
            "GIT_COMMITTER_NAME": "test", "GIT_COMMITTER_EMAIL": "t@example.com",
        }
        g1, h1 = ci.build_adopted_lock(make_lock(1), None, None, source_sha=SHA_A, retention_count=3, bootstrap=True)
        subprocess.run(["git", "-C", str(work), "checkout", "--orphan", ci.LOCK_BRANCH], check=True, env=git_env)
        (work / "lock.json").write_text(ci.encode(g1) + "\n", encoding="utf-8")
        (work / "history.json").write_text(ci.encode(h1) + "\n", encoding="utf-8")
        subprocess.run(["git", "-C", str(work), "add", "lock.json", "history.json"], check=True, env=git_env)
        subprocess.run(["git", "-C", str(work), "commit", "-q", "-m", "bootstrap"], check=True, env=git_env)
        subprocess.run(["git", "-C", str(work), "push", "-q", str(bare), f"HEAD:refs/heads/{ci.LOCK_BRANCH}"],
                       check=True, env=git_env)
        expected_sha = subprocess.check_output(["git", "-C", str(work), "rev-parse", "HEAD"], text=True).strip()

        got_sha, got_lock, got_hist = ci.fetch_lock_from_git(repo_url=str(bare), branch=ci.LOCK_BRANCH)
        self.assertEqual(got_sha, expected_sha)
        self.assertEqual(got_lock, g1)
        self.assertEqual(got_hist, h1)


class WorkflowContractTests(unittest.TestCase):
    @staticmethod
    def job(name):
        return re.split(r"\n  [a-z-]+:\n", WORKFLOW.split(f"\n  {name}:\n")[1], maxsplit=1)[0]

    def test_no_obsolete_ghcr_references_and_workflow_boundaries(self):
        for label, text in (("ci.yml", CI_WORKFLOW), ("msys2-weekly.yml", WORKFLOW), ("msys2-env", ENV)):
            self.assertNotIn("vehicle-sil-msys2-ci", text, label)
        self.assertNotIn("oras", WORKFLOW)
        self.assertNotIn("oras", ENV)
        self.assertNotIn("packages: write", WORKFLOW)
        self.assertNotIn("actions: write", WORKFLOW)
        self.assertNotIn("actions/cache/", WORKFLOW)
        self.assertNotIn("pull_request", WORKFLOW)
        self.assertIn("cron: '17 18 * * 6'", WORKFLOW)
        self.assertIn("default: validate", WORKFLOW)
        self.assertIn("\npermissions:\n  contents: read\nconcurrency:\n  group: msys2-weekly\n"
                      "  cancel-in-progress: false", WORKFLOW)
        self.assertEqual(WORKFLOW.count("contents: write"), 1)
        for job in ("plan", "discover", "compare", "verify", "validate-reuse"):
            self.assertNotIn("permissions:", self.job(job), job)

        adopt = self.job("adopt")
        for token in (
            "contents: write",
            "needs: [plan, compare, verify]",
            "github.ref == 'refs/heads/main'",
            "github.repository == 'rahanahu/vehicle-sil'",
            "needs.plan.outputs.publish_enabled == 'true'",
            "needs.plan.outputs.schedule_enabled == 'true'",
            "needs.plan.outputs.action != 'validate'",
            "needs.verify.result == 'success'",
            "validate-adopt-guard",
            'git push origin "$new_commit:refs/heads/$LOCK_BRANCH"',
        ):
            self.assertIn(token, adopt)
        self.assertNotIn("--force", adopt)
        self.assertNotIn("git push -f", adopt)
        self.assertNotIn("git push --force", adopt)
        self.assertLess(adopt.index("validate-adopt-guard"), adopt.index("git push origin"))

        verify = self.job("verify")
        self.assertIn("source: lockfile", verify)
        self.assertIn("cache-restore: 'false'", verify)
        self.assertIn("save-cache: 'false'", verify)
        self.assertIn("needs.compare.outputs.changed == 'true'", verify)

    def test_no_status_functions_in_env_blocks(self):
        status_fn = re.compile(r"\b(?:success|failure|cancelled|always)\s*\(")
        for label, text in (("ci.yml", CI_WORKFLOW), ("msys2-weekly.yml", WORKFLOW), ("msys2-env", ENV)):
            in_env = False
            env_indent = 0
            for lineno, line in enumerate(text.splitlines(), 1):
                stripped = line.strip()
                if not stripped or stripped.startswith("#"):
                    continue
                indent = len(line) - len(line.lstrip(" "))
                if stripped.startswith("env:"):
                    in_env = True
                    env_indent = indent
                    continue
                if in_env and indent <= env_indent:
                    in_env = False
                if in_env:
                    self.assertIsNone(status_fn.search(line), f"{label}:{lineno} status function in env: {line}")

    @unittest.skipUnless(BASH, "requires POSIX Bash")
    def test_adopt_rejects_stale_or_unreachable_main_before_any_push(self):
        adopt = self.job("adopt").split("      - if: failure()", 1)[0]
        script = textwrap.dedent(adopt.split("        run: |\n", 1)[1])
        self.assertIn('git push origin "$new_commit:refs/heads/$LOCK_BRANCH"', script)
        mocks = r"""
            git() {
              echo "git $*" >> calls
              printf '%s\trefs/heads/main\n' "$TIP"
              return "$GIT_STATUS"
            }
        """
        for mode in ("bootstrap", "update", "rollback"):
            for tip, status, expected in ((SHA_B, "0", 1), (SHA_A, "1", 1), (SHA_A, "128", 128)):
                with self.subTest(mode=mode, status=status), tempfile.TemporaryDirectory() as tmp:
                    env = dict(os.environ, MODE=mode, GITHUB_SHA=SHA_A, TIP=tip, GIT_STATUS=status,
                               GITHUB_STEP_SUMMARY="summary", LOCK_BRANCH=ci.LOCK_BRANCH,
                               BASE_COMMIT="" if mode == "bootstrap" else SHA_A, BASE_SEQUENCE="0",
                               TARGET_GENERATION="lock-1-aaaaaaaaaaaa")
                    root = Path(tmp)
                    (root / "run.sh").write_text(mocks + script, encoding="utf-8", newline="\n")
                    self.assertEqual(subprocess.run([BASH, "-n", "run.sh"], cwd=tmp).returncode, 0)
                    proc = subprocess.run([BASH, "run.sh"], env=env, cwd=tmp, capture_output=True, text=True)
                    self.assertEqual(proc.returncode, expected, proc.stderr)
                    self.assertEqual((root / "calls").read_text(encoding="utf-8").splitlines(),
                                     ["git ls-remote origin refs/heads/main"])
                    self.assertIn("Stage=live-main", (root / "summary").read_text(encoding="utf-8"))

    def test_pinned_actions_and_msys2_env_contract(self):
        for text in (WORKFLOW, ENV, VERIFY):
            for line in text.splitlines():
                if "uses:" in line and "uses: ./" not in line:
                    self.assertRegex(line, r"uses: \S+@[a-f0-9]{40} # v\d+\.\d+\.\d+$")
        self.assertEqual(ENV.count("msys2/setup-msys2@"), 1)
        self.assertIn("if: inputs.source == 'cache' && steps.restore.outputs.cache-hit != 'true'\n"
                      "      uses: msys2/setup-msys2@", ENV)
        self.assertIn("CCACHE_COMPILERCHECK=content", ENV)
        self.assertIn("msys64-ucrt64-lock-v1-${{ inputs.profile }}-${{ steps.lock-meta.outputs[format('{0}_lock_hash', inputs.profile)] }}", ENV)
        self.assertIn("install-lock", ENV)
        self.assertIn("read-lock", ENV)
        self.assertIn("taskkill /F /FI 'MODULES eq msys-2.0.dll'", ENV)
        self.assertIn("Failed to remove corrupt MSYS2 cache directory", ENV)
        self.assertIn('"`"$msysRoot\\usr\\bin\\bash.exe`" -leo pipefail %*"', ENV)
        self.assertIn('"`"$msysRoot\\usr\\bin\\bash.exe`" -leo pipefail %*"', WORKFLOW)
        self.assertNotIn("&require-main", WORKFLOW)
        self.assertIn("--allow-historical-recipe", self.job("plan"))
        self.assertNotIn("continue-on-error", ENV + WORKFLOW)


if __name__ == "__main__":
    unittest.main()
