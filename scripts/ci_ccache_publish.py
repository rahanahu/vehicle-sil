#!/usr/bin/env python3
# SPDX-License-Identifier: MIT
"""Trusted main-only ccache writer. Treat CI artifacts as data, never as scripts."""

import argparse
import concurrent.futures
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from urllib.parse import quote
import zipfile

import ci_ccache_oci as oci
import ci_msys2
from ci_msys2 import DIGEST, encode, integer, load, matches, require

WORKFLOW = ".github/workflows/ci.yml"
REPO_API = f"repos/{oci.REPO}"
API = f"{REPO_API}/actions"
CHECKS = {"all checks", "linux (linux-clang-tsan)"}
PREFIX = "ccache-candidate-"
MAX_WORKERS = 4
_SUMMARY_BUFFER = threading.local()


def repo_api(endpoint, *, accept=None):
    cmd = ["gh", "api"]
    if accept:
        cmd.extend(["-H", f"Accept: {accept}"])
    cmd.append(f"{REPO_API}/{endpoint}")
    stdout = subprocess.run(cmd, stdout=subprocess.PIPE, check=True, timeout=300).stdout
    return stdout if accept == "application/vnd.github.raw+json" else json.loads(stdout)


def api(endpoint, *, output=subprocess.PIPE):
    result = subprocess.run(["gh", "api", f"{API}/{endpoint}"], stdout=output, check=True, timeout=300)
    if output == subprocess.PIPE:
        return json.loads(result.stdout)


def pages(endpoint, key):
    separator = "&" if "?" in endpoint else "?"
    rows = []
    count = None
    for page in range(1, 11):
        response = api(f"{endpoint}{separator}per_page=100&page={page}")
        total = integer(response["total_count"], 0)
        require((count is None or count == total) and isinstance(response[key], list), "API pagination drift")
        count = total
        rows.extend(response[key])
        if len(rows) >= count or not response[key]:
            break
    require(len(rows) == count == len({integer(row["id"]) for row in rows}), "incomplete API response")
    return rows


def git(*args):
    return subprocess.check_output(["git", *args], text=True, timeout=30).strip()


def verify_ancestor(base_sha, tip_sha, *, reason="main checkout is stale"):
    require(matches(r"[0-9a-f]{40}", base_sha) and matches(r"[0-9a-f]{40}", tip_sha), reason)
    if base_sha == tip_sha:
        return
    data = repo_api(f"compare/{base_sha}...{tip_sha}")
    require(isinstance(data, dict) and data.get("status") in ("ahead", "identical")
            and integer(data.get("behind_by", 0), 0) == 0, reason)


def fetch_live_config_at(ref):
    require(matches(r"[0-9a-f]{40}", ref), "invalid remote main sha")
    raw = repo_api(f"contents/.github/ccache-ci.json?ref={ref}", accept="application/vnd.github.raw+json")
    require(isinstance(raw, (bytes, bytearray)) and 0 < len(raw) <= 65536, "invalid remote ccache config")
    with tempfile.TemporaryDirectory() as tmp:
        path = Path(tmp) / "ccache-ci.json"
        path.write_bytes(raw)
        return oci.read_config(path)


def live_config():
    head = git("rev-parse", "HEAD")
    require(os.environ["GITHUB_REPOSITORY"] == oci.REPO and os.environ["GITHUB_REF"] == oci.MAIN
            and matches(r"[0-9a-f]{40}", head) and git("rev-parse", "origin/main") == head,
            "main checkout is stale")
    remote = git("ls-remote", "origin", oci.MAIN)
    suffix = f"\t{oci.MAIN}"
    require(remote.endswith(suffix), "main checkout is stale")
    live_tip = remote[:-len(suffix)]
    require(matches(r"[0-9a-f]{40}", live_tip), "main checkout is stale")
    local_config = oci.read_config()
    if live_tip != head:
        verify_ancestor(head, live_tip)
        require(fetch_live_config_at(live_tip) == local_config, "live ccache configuration changed")
    return live_tip, local_config


def eligible_run(run, workflow_id):
    return (run["workflow_id"] == workflow_id and run["path"] == WORKFLOW
            and run["event"] == "push" and run["head_branch"] == "main"
            and run["head_repository"]["full_name"] == oci.REPO
            and run.get("status") == "completed" and run["conclusion"] == "success"
            and integer(run["run_attempt"]) == 1)


def require_checks(run):
    # The attempt-specific endpoint binds the proof even if individual jobs omit run_attempt.
    jobs = pages(f"runs/{run['id']}/attempts/1/jobs", "jobs")
    proofs = [job for job in jobs if job["name"] in CHECKS]
    require({job["name"] for job in proofs} == CHECKS and len(proofs) == len(CHECKS)
            and all(job["conclusion"] == "success" and job["run_id"] == run["id"]
                    and job["head_sha"] == run["head_sha"] and job.get("run_attempt", 1) == 1
                    for job in proofs), "missing successful all checks or TSan proof")


def artifacts(run):
    selected = {}
    for item in pages(f"runs/{run['id']}/artifacts", "artifacts"):
        if not item["name"].startswith(PREFIX) or item["expired"] is True:
            continue
        preset = item["name"][len(PREFIX):]
        source = item["workflow_run"]
        require(preset in oci.PRESET_SPECS and preset not in selected and item["expired"] is False
                and source["id"] == run["id"] and source["head_sha"] == run["head_sha"]
                and source["head_branch"] == "main" and source["head_repository_id"] == run["head_repository"]["id"]
                and integer(item["size_in_bytes"]) <= oci.PRESET_SPECS[preset][0] + 2_000_000,
                "unexpected candidate provenance")
        selected[preset] = integer(item["id"])
    return selected


def preflight():
    head, config = live_config()
    event = load(os.environ["GITHUB_EVENT_PATH"])
    automatic = os.environ["GITHUB_EVENT_NAME"] == "workflow_run"
    require(automatic or os.environ["GITHUB_EVENT_NAME"] == "workflow_dispatch", "unexpected event")
    action = "publish-from-run" if automatic else event["inputs"]["action"]
    preparing = config["ccache_source"] == "cache"
    if action in ("validate", "verify-restore") or (automatic and (preparing or not config["publish_enabled"])):
        return {}
    require(config["publish_enabled"], "publication disabled")
    plan = dict(head=head, epoch=config["publish_epoch"], action=action, config=config)
    if action == "rollback":
        # Emergency rollback intentionally bypasses the newer-successful-CI check while enforcing config parity and :current optimistic locking.
        target = event["inputs"]["target_digest"].removeprefix("@")
        require(matches(DIGEST, target), "invalid rollback request")
        verify_ancestor(os.environ["GITHUB_SHA"], head, reason="invalid rollback request")
        return dict(plan, target=target)
    initial = action in ("inspect-from-run", "bootstrap")
    require((initial and preparing) or (not preparing and action == "publish-from-run"),
            "wrong phase or stale main tip")
    if initial:
        verify_ancestor(os.environ["GITHUB_SHA"], head, reason="wrong phase or stale main tip")
    workflow = api("workflows/ci.yml")
    workflow_id = integer(workflow["id"])
    require(workflow["path"] == WORKFLOW, "unexpected workflow path")
    run_id = str(event["workflow_run"]["id"] if automatic else event["inputs"].get(
        "source_run_id" if initial else "run_id", ""))
    require(matches("[1-9][0-9]*", run_id), "invalid source run ID")
    run = api(f"runs/{run_id}")
    require(integer(run["id"]) == int(run_id) and eligible_run(run, workflow_id)
            and matches(r"[a-f0-9]{40}", run["head_sha"]), "ineligible CI source")
    if automatic:
        trigger = event["workflow_run"]
        require(eligible_run(trigger, workflow_id) and trigger["head_sha"] == run["head_sha"]
                and trigger["run_number"] == run["run_number"], "source run changed")
    git("merge-base", "--is-ancestor", run["head_sha"], "origin/main")
    require_checks(run)
    ids = artifacts(run)
    if initial:
        require_complete(ids)
    if not ids:
        return {}
    number = integer(run["run_number"])
    since = quote(">=" + run["created_at"], safe="")
    runs = pages(f"workflows/{workflow_id}/runs?branch=main&event=push&status=success&created={since}", "workflow_runs")
    require(any(r["id"] == run["id"] for r in runs), "source missing from successful runs")
    newer_runs = [r for r in runs if integer(r["run_number"]) > number and eligible_run(r, workflow_id)]
    if newer_runs:
        require(not initial, "newer successful main CI supersedes this run")
        covered = set()
        for newer in newer_runs:
            try:
                require_checks(newer)
                covered.update(artifacts(newer).keys())
            except oci.ERRORS:
                continue
            if ids.keys() <= covered:
                print("Newer successful main CI supersedes this run")
                return {}
    return dict(plan, run_id=run["id"], number=number, sha=run["head_sha"], artifacts=ids)


def require_complete(ids):
    require(set(ids) == set(oci.PRESET_SPECS) and len(set(ids.values())) == len(ids),
            "expected nine distinct candidates from one main run")


def download(directory, preset, artifact_id, plan):
    directory.mkdir()
    cap = oci.PRESET_SPECS[preset][0]
    with tempfile.TemporaryFile() as stream:
        api(f"artifacts/{integer(artifact_id)}/zip", output=stream)
        with zipfile.ZipFile(stream) as package:
            require(sorted(package.namelist()) == [oci.ARCHIVE, "metadata.json"], "unexpected candidate files")
            for name, limit in (("metadata.json", 4096), (oci.ARCHIVE, cap)):
                size = package.getinfo(name).file_size
                require(0 < size <= limit, "oversized candidate")
                with package.open(name) as src, (directory / name).open("xb") as dst:
                    remaining = size
                    while chunk := src.read(min(remaining + 1, 1024 * 1024)):
                        remaining -= len(chunk)
                        require(remaining >= 0, "oversized candidate stream")
                        dst.write(chunk)
                    require(remaining == 0, "truncated candidate stream")
    entry = oci.validate_entry(preset, load(directory / "metadata.json"), staged=False)
    archive = directory / oci.ARCHIVE
    require(entry["source_sha"] == plan["sha"] and entry["source_run_id"] == plan["run_id"]
            and entry["source_run_number"] == plan["number"] and entry["publish_epoch"] == plan["epoch"]
            and entry["compat"]["format_epoch"] == oci.FORMAT_EPOCH and archive.stat().st_size == entry["size_bytes"],
            "candidate does not match verified source")
    details = oci.verify_archive(archive, entry["archive_sha256"], cap, objects_only=True)
    if plan.get("action") == "inspect-from-run":
        _record_summary(f"| {preset} | {artifact_id} | {details['objects']} | {entry['size_bytes']} | "
                        f"{details['expanded_bytes']} | `{entry['archive_sha256']}` |")
    return entry


def stage(registry, path, tag):
    media = "application/json" if path.name == oci.CHANNEL else "application/zstd"
    info = registry.run("push", registry.tagged(tag, path.parent), "--format", "json",
                        "--annotation", f"org.opencontainers.image.source=https://github.com/{oci.REPO}",
                        f"{path.name}:{media}", cwd=path.parent, timeout=300)
    digest = json.loads(info)["digest"]
    require(matches(DIGEST, digest), "invalid staged digest")
    return digest


def require_adopted_windows(batch):
    windows = [entry["compat"] for preset, entry in batch.items() if oci.PRESET_SPECS[preset][1]]
    if not windows:
        return
    settings = ci_msys2.read_config()
    source = settings["ci_source"]
    if source == "lockfile":
        # An adoption may have happened while this CI run was building or queued.
        _sha, lock, _hist = ci_msys2.fetch_lock_from_git(branch=settings["lock_branch"])
        require(lock is not None, "MSYS2 lock branch missing")
        adopted = lock["env_id"]
    else:
        packages = ci_msys2.config_outputs(settings)
    for identity in windows:
        profile = identity["preset"].removeprefix("windows-mingw-")
        expected = adopted if source == "lockfile" else packages[profile + "_pkg_hash"]
        require(identity["msys2_source"] == source and identity["msys2_env_id_or_pkg_hash"] == expected,
                "MSYS2 environment no longer adopted")


def _record_summary(message):
    buf = getattr(_SUMMARY_BUFFER, "lines", None)
    if buf is not None:
        buf.append(message)
    else:
        summary(message)


def verified_batch(plan, root):
    targets = sorted(plan["artifacts"])

    def download_one(preset):
        lines = []
        _SUMMARY_BUFFER.lines = lines
        try:
            entry = download(root / preset, preset, plan["artifacts"][preset], plan)
            return preset, entry, lines
        finally:
            _SUMMARY_BUFFER.lines = None

    if len(targets) <= 1:
        outcomes = [download_one(preset) for preset in targets]
    else:
        pool = concurrent.futures.ThreadPoolExecutor(max_workers=min(MAX_WORKERS, len(targets)))
        try:
            futures = [pool.submit(download_one, preset) for preset in targets]
            outcomes = [future.result() for future in futures]
        except BaseException:
            pool.shutdown(wait=True, cancel_futures=True)
            raise
        else:
            pool.shutdown(wait=True)
    batch = {}
    for preset, entry, lines in outcomes:
        batch[preset] = entry
        for line in lines:
            summary(line)
    require(len({e["cpp_hash"] for e in batch.values()}) == 1, "inconsistent C++ inputs")
    require_adopted_windows(batch)
    return batch


def publish(registry, config, plan, root, guard, *, check_tip=None):
    t_total = time.monotonic()
    base = registry.resolve()
    if plan["action"] == "bootstrap":
        require_complete(plan["artifacts"])
        require(not base and config["ccache_source"] == "cache", "bootstrap requires absent current")
    else:
        require(base and (plan["action"] == "rollback" or
                          (plan["action"] == "publish-from-run" and config["ccache_source"] == "ghcr")),
                "existing channel required")
    current = registry.channel(base) if base else None
    sequence = current["sequence"] if current else 0
    tag = f"stage-{os.environ['GITHUB_RUN_ID']}-{os.environ['GITHUB_RUN_ATTEMPT']}"
    target_digest = plan.get("target", "")
    target = None
    t_verified = None
    t_stage = None
    if target_digest:
        require(current and any(g["digest"] == target_digest for g in current["history"]), "target not retained")
        target = registry.channel(target_digest)
        candidate = oci.plan_rollback(config, current, base, target_digest, target)
        t0 = time.monotonic()
        for preset, entry in candidate["presets"].items():
            registry.snapshot(preset, entry)
        t_verified = time.monotonic() - t0
    else:
        require(not current or (current["source_run_number"] < plan["number"]
                and current["publish_epoch"] == plan["epoch"]), "stale source run or epoch")
        t0 = time.monotonic()
        batch = verified_batch(plan, root)
        t_verified = time.monotonic() - t0
        targets = sorted(batch)

        def stage_one(preset):
            entry = dict(batch[preset])
            entry["digest"] = stage(registry, root / preset / oci.ARCHIVE, f"{tag}-{preset}")
            entry["published_at"] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
            registry.snapshot(preset, entry)
            return preset, entry

        guard()
        t0 = time.monotonic()
        if len(targets) <= 1 or registry.layout is not None:
            staged_entries = [stage_one(preset) for preset in targets]
        else:
            with concurrent.futures.ThreadPoolExecutor(max_workers=min(MAX_WORKERS, len(targets))) as pool:
                staged_entries = list(pool.map(stage_one, targets))
        t_stage = time.monotonic() - t0
        batch = {preset: entry for preset, entry in staged_entries}
        candidate = oci.build_channel_manifest(config, current, base, batch)
    t0 = time.monotonic()
    path = root / oci.CHANNEL
    path.write_text(encode(candidate), encoding="utf-8")
    guard()
    staged = stage(registry, path, tag + "-channel")
    require(registry.channel(staged) == candidate, "channel readback mismatch")
    summary(f"Previous channel `{base or 'absent'}`, staged `{staged}`, sequence {candidate['sequence']}.")
    if not target_digest:
        require_adopted_windows(batch)
    guard()
    live_digest = registry.resolve()
    live = registry.channel(live_digest) if live_digest else None
    if not base:
        tags = registry.list_tags()
        require(tag + "-channel" in tags and registry.tag not in tags, "cannot prove bootstrap absence")
    oci.validate_publish_guard(config, live, live_digest, base, sequence, candidate, target_digest, target)
    guard()
    if check_tip:
        check_tip()
    registry.run("tag", f"{registry.repo}@{staged}", registry.tag)
    t_channel_and_tag = time.monotonic() - t0
    t_all = time.monotonic() - t_total
    timing_parts = [f"action={plan['action']}", f"presets={len(candidate['presets']) if target_digest else len(batch)}"]
    if t_verified is not None:
        timing_parts.append(f"verify_rollback={t_verified:.2f}s" if target_digest else f"verified_batch={t_verified:.2f}s")
    if t_stage is not None:
        timing_parts.append(f"stage={t_stage:.2f}s")
    timing_parts.append(f"channel_and_tag={t_channel_and_tag:.2f}s")
    timing_parts.append(f"total={t_all:.2f}s")
    summary("Publish timings: " + ", ".join(timing_parts) + ".")


def _replace_relay_archive(source_archive, relay_root, preset):
    dest_dir = relay_root / preset
    dest_dir.mkdir(parents=True, exist_ok=True)
    dest = dest_dir / oci.ARCHIVE
    tmp = dest_dir / f".{oci.ARCHIVE}.tmp.{os.getpid()}"
    try:
        shutil.copyfile(source_archive, tmp)
        tmp.replace(dest)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


def _normalize_published_at(raw):
    if isinstance(raw, str):
        try:
            oci.timestamp(raw)
            return raw
        except ValueError:
            pass
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _require_adopted_windows_entry(preset, entry, adopted_windows):
    if not oci.PRESET_SPECS[preset][1]:
        return
    if adopted_windows is None:
        require_adopted_windows({preset: entry})
        return
    source = adopted_windows.get("msys2_source")
    identity = entry["compat"]
    if source == "lockfile":
        expected = adopted_windows.get("adopted_id", "")
        require(bool(expected), "MSYS2 environment no longer adopted")
    elif source == "cache":
        profile = preset.removeprefix("windows-mingw-")
        expected = ci_msys2.config_outputs(ci_msys2.read_config())[profile + "_pkg_hash"]
    else:
        raise ValueError("MSYS2 environment no longer adopted")
    require(
        identity["msys2_source"] == source and identity["msys2_env_id_or_pkg_hash"] == expected,
        "MSYS2 environment no longer adopted",
    )


def fetch_newer_candidates(
    config,
    presets,
    channel_json,
    channel_status,
    ready,
    rejected,
    relay_root,
    *,
    channel_run_number=0,
    adopted_windows=None,
    max_runs=3,
):
    """Overlay verified candidate artifacts from a newer successful main CI run while GHCR publication catches up.

    Strictly read-only (`actions: read`). On any API, provenance, or archive error, preserves the
    last disk-consistent state so builds never lose their baseline cache or desync metadata.
    """
    base_result = dict(
        channel_json=dict(channel_json),
        channel_status=channel_status,
        ready=list(ready),
        rejected=list(rejected),
    )
    if (
        channel_status not in ("ok", "missing")
        or not presets
        or config["ccache_source"] != "ghcr"
        or not config.get("publish_enabled")
    ):
        return base_result

    updated_channel = dict(channel_json)
    ready_set = set(ready)
    rejected_set = set(rejected)
    committed = False

    def current_result():
        if not committed:
            return base_result
        return dict(
            channel_json=updated_channel,
            channel_status="ok" if updated_channel else channel_status,
            ready=sorted(ready_set),
            rejected=sorted(rejected_set),
        )

    try:
        high_water = max(
            [integer(channel_run_number, 0)]
            + [integer(entry["source_run_number"]) for entry in channel_json.values()]
        )
        workflow = api("workflows/ci.yml")
        workflow_id = integer(workflow["id"])
        require(workflow["path"] == WORKFLOW, "unexpected workflow path")
        resp = api(f"workflows/{workflow_id}/runs?branch=main&event=push&status=success&per_page=10")
        raw_runs = resp.get("workflow_runs")
        require(isinstance(raw_runs, list), "invalid workflow_runs payload")
        eligible = [
            r for r in raw_runs
            if eligible_run(r, workflow_id)
            and matches(r"[a-f0-9]{40}", r.get("head_sha", ""))
            and integer(r["run_number"]) > high_water
        ]
        eligible.sort(key=lambda r: integer(r["run_number"]), reverse=True)
        if not eligible:
            return base_result

        main_head = git("rev-parse", "HEAD")
        require(matches(r"[0-9a-f]{40}", main_head), "invalid main checkout head")
        stale = set(presets)

        for run in eligible[:max_runs]:
            if not stale:
                break
            run_number = integer(run["run_number"])
            try:
                verify_ancestor(run["head_sha"], main_head, reason="candidate commit is not on main")
                require_checks(run)
                cand_ids = artifacts(run)
            except (*oci.ERRORS, zipfile.BadZipFile):
                continue
            targets = sorted(stale & cand_ids.keys())
            if not targets:
                continue
            plan = dict(
                run_id=integer(run["id"]),
                number=run_number,
                sha=run["head_sha"],
                epoch=config["publish_epoch"],
                action="fetch-newer",
            )
            with tempfile.TemporaryDirectory() as tmp:
                tmp_root = Path(tmp)

                def fetch_one(preset):
                    try:
                        entry = download(tmp_root / preset, preset, cand_ids[preset], plan)
                        return preset, entry, None
                    except (*oci.ERRORS, zipfile.BadZipFile) as exc:
                        return preset, None, exc

                if len(targets) <= 1:
                    outcomes = [fetch_one(preset) for preset in targets]
                else:
                    with concurrent.futures.ThreadPoolExecutor(max_workers=min(4, len(targets))) as pool:
                        outcomes = list(pool.map(fetch_one, targets))

                published_at = _normalize_published_at(run.get("updated_at"))
                for preset, entry, exc in outcomes:
                    if exc is not None or entry is None:
                        print(f"::warning::Cannot use newer main candidate for {preset}, keeping registry snapshot")
                        continue
                    try:
                        enriched = dict(entry)
                        enriched["digest"] = f"sha256:{entry['archive_sha256']}"
                        enriched["published_at"] = published_at
                        _require_adopted_windows_entry(preset, enriched, adopted_windows)
                        oci.validate_entry(preset, enriched, staged=True)
                        _replace_relay_archive(tmp_root / preset / oci.ARCHIVE, relay_root, preset)
                    except (*oci.ERRORS, zipfile.BadZipFile):
                        print(f"::warning::Cannot relay newer main candidate for {preset}, keeping registry snapshot")
                        continue
                    updated_channel[preset] = enriched
                    ready_set.add(preset)
                    rejected_set.discard(preset)
                    stale.discard(preset)
                    committed = True

        return current_result()
    except (*oci.ERRORS, zipfile.BadZipFile):
        print("::warning::Cannot check newer main candidates, keeping registry channel")
        return current_result()


def summary(message):
    print(message)
    if path := os.environ.get("GITHUB_STEP_SUMMARY"):
        with open(path, "a", encoding="utf-8") as stream:
            print(message, file=stream)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("preflight", "publish", "fetch-newer"))
    args = parser.parse_args()
    if args.command == "fetch-newer":
        config = oci.read_config()
        env = os.environ
        presets = oci.scheduled_presets(env) if config["ccache_source"] == "ghcr" else set()
        subset = oci.parse_preset_filter(env.get("FETCH_PRESETS"))
        if subset is not None:
            presets &= subset
        channel_json = json.loads(env.get("CHANNEL_JSON") or "{}", object_pairs_hook=oci.unique)
        require(isinstance(channel_json, dict), "invalid channel json")
        channel_status = env.get("CHANNEL_STATUS") or "unavailable"
        raw_run_num = env.get("CHANNEL_RUN_NUMBER", "").strip()
        channel_run_number = integer(int(raw_run_num), 0) if raw_run_num else 0
        ready = json.loads(env.get("READY") or "[]")
        require(isinstance(ready, list) and all(isinstance(p, str) for p in ready), "invalid ready list")
        rejected = json.loads(env.get("REJECTED") or "[]")
        require(isinstance(rejected, list) and all(isinstance(p, str) for p in rejected), "invalid rejected list")
        adopted_windows = None
        if env.get("MSYS2_SOURCE"):
            adopted_windows = dict(
                msys2_source=env["MSYS2_SOURCE"],
                adopted_id=env.get("ADOPTED_ID", ""),
            )
        relay_root = Path(env["RUNNER_TEMP"]) / "ccache-relay"
        oci.write_outputs(
            fetch_newer_candidates(
                config,
                presets,
                channel_json,
                channel_status,
                ready,
                rejected,
                relay_root,
                channel_run_number=channel_run_number,
                adopted_windows=adopted_windows,
            )
        )
        return
    if args.command == "preflight":
        plan = preflight()
        if plan.get("action") == "inspect-from-run":
            summary(f"### Main CI {plan['run_id']} at `{plan['sha']}`, epoch {plan['epoch']}\n")
            summary("| Preset | Artifact ID | Objects | Compressed bytes | Expanded bytes | SHA-256 |")
            summary("|---|---:|---:|---:|---:|---|")
            with tempfile.TemporaryDirectory() as tmp:
                batch = verified_batch(plan, Path(tmp))
            summary(f"\nVerified 9/9 presets, C++ inputs `{next(iter(batch.values()))['cpp_hash']}`.")
            plan = {}
        oci.write_outputs(dict(should_publish=bool(plan), plan=plan))
        return
    plan = json.loads(os.environ["PUBLISH_PLAN"])
    require(isinstance(plan, dict) and isinstance(plan.get("config"), dict),
            "source, configuration or artifacts changed")
    config = oci.read_config()
    require(config == plan["config"], "source, configuration or artifacts changed")
    seen_head = [plan.get("head", "")]

    def guard():
        current_plan = preflight()
        require(bool(plan) and bool(current_plan), "source, configuration or artifacts changed")
        current_body = {k: v for k, v in current_plan.items() if k != "head"}
        expected_body = {k: v for k, v in plan.items() if k != "head"}
        require(current_body == expected_body, "source, configuration or artifacts changed")
        current_head = current_plan.get("head", "")
        verify_ancestor(seen_head[0], current_head, reason="source, configuration or artifacts changed")
        seen_head[0] = current_head

    def check_tip():
        live_tip, live_cfg = live_config()
        require(live_cfg == plan["config"] and live_cfg == config, "main tip or configuration changed")
        verify_ancestor(seen_head[0], live_tip, reason="main tip or configuration changed")
        seen_head[0] = live_tip

    guard()
    with tempfile.TemporaryDirectory() as tmp:
        publish(oci.Registry(config), config, plan, Path(tmp), guard, check_tip=check_tip)


if __name__ == "__main__":
    try:
        main()
    except (*oci.ERRORS, zipfile.BadZipFile) as exc:
        sys.exit(f"ccache publisher: {exc}")
