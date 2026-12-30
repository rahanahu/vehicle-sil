# Maintaining the Windows CI toolchain

[Configuration](../.github/msys2-ci.json) · [Weekly workflow](../.github/workflows/msys2-weekly.yml) · [Offline checks](../scripts/ci_msys2.py)

## Overview

Windows CI pins the full transitive MSYS2 UCRT64 package set directly against official `https://repo.msys2.org` URLs, SHA-256 checksums, and PGP `.sig` signatures—with zero binary redistribution in GHCR and zero GitHub Releases. The adopted lockfile (`lock.json`) and retained generation history (`history.json`) live on the metadata-only orphan branch `ci-data/msys2-lock`.

## Validate before enabling adoption

The initial settings are `publish_enabled: false`, `schedule_enabled: false`, `ci_source: cache`, `lock_branch: ci-data/msys2-lock`, and `retention_count: 3`. Existing CI continues running unchanged before the first lockfile exists. Start the manual validation from the repository root:

```sh
gh workflow run msys2-weekly.yml --ref main -f action=validate
```

Only read access to repository contents is needed:

- `plan` validates `.github/msys2-ci.json`, runs offline unit tests, checks live `ci-data/msys2-lock` status, and resolves the latest official `msys2-base-x86_64-*.tar.zst` tarball and SHA-256 once for both profiles.
- `discover` runs on clean Windows runners for both UCRT64 profiles (`release` with Python `jsonschema`, `control` with shared `gRPC`) strictly against `https://repo.msys2.org`, records base and final `pacman -Q` inventories, computes `removed_base_packages`, verifies every downloaded `.pkg.tar.zst` SHA-256 against the synced pacman databases, and uploads tiny JSON lockfile candidates (zero binaries).
- `compare` merges both profiles into a candidate `lock.json` and computes `env_id`, `packages_hash`, and `lock_hash`.
- `verify` runs on fresh clean Windows runners with `cache-restore: false` and `save-cache: false`, proving full cold reproduction from `repo.msys2.org` with `LocalFileSigLevel = Required` and exact `pacman -Q` parity before running the [Windows build checks](../.github/actions/windows-verify/action.yml).
- `validate-reuse` restores the verified `.ccache` artifact onto another clean cold-reproduced Windows runner and compares ccache hits, misses, and build times at the same SHA and after adding a temporary constant to one launcher source file. Validation writes neither to `ci-data/msys2-lock` nor to the shared Actions Cache.

## Enable in stages

1. After approval, enable only `publish_enabled` through a reviewed change on `main`. Update the initial-state assertions in [the MSYS2 tests](../tests/scripts/test_ci_msys2.py) and [workflow tests](../tests/scripts/test_ci_workflow.py) with each approved configuration change. Dispatch `bootstrap` once from `main` with `action=bootstrap`. An existing `ci-data/msys2-lock` branch blocks bootstrap. `adopt` pushes ONLY `lock.json` and `history.json` to `refs/heads/ci-data/msys2-lock` after both Release and Control pass cold verification.
2. Before setting `ci_source` to `lockfile`, verify read-only `git fetch --depth=1 https://github.com/rahanahu/vehicle-sil.git refs/heads/ci-data/msys2-lock` works across `main`, same-repo PRs, and fork PRs. When either Windows job runs in `lockfile` mode, `changes` resolves `ci-data/msys2-lock` ONCE to a fixed commit SHA, validates `lock.json` via `read-lock`, and passes that exact commit SHA to both Windows jobs so Release and Control never mix generations mid-run. [The environment action](../.github/actions/msys2-env/action.yml) restores Actions Cache key `msys64-ucrt64-lock-v1-<profile>-<lock_hash>`, verifies `pacman -Q` parity on hit (discarding corrupt caches), and cold-installs strictly from pinned `repo.msys2.org` URLs on miss without ever falling back to `update: true` or mirrors. It also sets `CCACHE_COMPILERCHECK=content` so compiler caches stay compatible across cache-restored and cold-reproduced runners.
3. Check `main` and a small PR for MSYS2 cache reuse, ccache reuse, duration, and unchanged build proofs. Then enable `schedule_enabled` for Sunday 03:17 JST (Saturday 18:17 UTC). Use `action=update` for an urgent refresh. Both publication and scheduling must be enabled for scheduled updates.

Comparison hashes sorted `pacman -Q` names and versions including transitive dependencies, the profile, `MSYSTEM`, `recipe_version`, and base tarball SHA-256—catching header-only package bumps. Bump `recipe_version` for changes to environment construction. When Release, Control, base SHA-256, and `recipe_version` all match the adopted lockfile, `verify` and `adopt` are skipped cleanly. A network or git error reading `ci-data/msys2-lock` fails closed and is never treated as "no diff" or "absent".

## Cache capacity and storage

Legacy `cache` mode preserves `msys64-ucrt64-v1-<runner_image>-<pkg_hash>` and `ccache-<preset>-<pkg_hash>-<compiler_hash>-<cpp_hash>`. In `lockfile` mode, MSYS2 Actions Cache slots remain budgeted inside the unified 10 GB (`10,000,000,000` B, `200 MB` headroom) budget planner under `msys64-ucrt64-lock-v1-<profile>-<lock_hash>`, and Windows compiler caches use `ccache-msys2-v2-<preset>-<env_id>-<compiler_hash>-<cpp_hash>`. Main CI saves newly built MSYS2 directories on `main` only when granted by the budget planner and within the measured compressed size cap.

Disabled schedules skip quietly. Manual `bootstrap`, `update`, and `rollback` requests fail when `publish_enabled` is `false`. The `adopt` job runs only on `refs/heads/main`, re-checks `origin/main == GITHUB_SHA` and live `ci-data/msys2-lock` HEAD via `validate-adopt-guard`, and performs a normal non-force fast-forward push to `refs/heads/ci-data/msys2-lock`.

`history.json` retains the last `retention_count` (default `3`) complete lockfile generations so rollback is atomic and requires no external archive storage.

## Failure and rollback

Subscribe to Actions failure notifications and inspect the failed job and adoption summary. The workflow serializes writers via `concurrency: { group: msys2-weekly, cancel-in-progress: false }`. Inspect the live metadata branch with:

```sh
dir=$(mktemp -d)
git -C "$dir" init -q
git -C "$dir" fetch --depth=1 --no-tags https://github.com/rahanahu/vehicle-sil.git refs/heads/ci-data/msys2-lock
git -C "$dir" show FETCH_HEAD:lock.json > "$dir/lock.json"
git -C "$dir" show FETCH_HEAD:history.json > "$dir/history.json"
python3 -S scripts/ci_msys2.py read-lock --lock "$dir/lock.json" --history "$dir/history.json"
jq '.generations[] | {sequence,generation_id,env_id,published_at}' "$dir/history.json"
```

Choose a retained `generation_id` from `history.json` as `TARGET`. With `publish_enabled: true`, dispatch rollback from `main`. Rollback creates a new monotonic `sequence` and `generation_id` restoring that retained lockfile while keeping the displaced generation in `history.json`:

```sh
gh workflow run msys2-weekly.yml --ref main -f action=rollback -f target_generation="$TARGET"
```
