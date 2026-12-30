# Maintaining the Windows CI toolchain

[Configuration](../.github/msys2-ci.json) · [Weekly workflow](../.github/workflows/msys2-weekly.yml) · [Offline checks](../scripts/ci_msys2.py)

## Validate before enabling publication

The initial settings are `publish_enabled: false`, `schedule_enabled: false` and `ci_source: cache`. Existing CI can run before the first image exists. Start the manual check from the repository root.

```sh
gh workflow run msys2-weekly.yml --ref main -f action=validate
```

Only read access to repository contents is needed. Each UCRT64 profile gets a full update. Release includes Python jsonschema, Control includes shared gRPC. A second Windows runner checks the pre-build archive hash, paths and installed inventory, then runs the [Windows build checks](../.github/actions/windows-verify/action.yml). A third restores the same archive and the verified compiler cache from one-day artifacts. Check each job summary for successful restoration, then compare ccache hits, misses and build time at the same SHA and after adding a temporary constant to one launcher source file. Validation uses neither GHCR nor the shared Actions cache.

## Enable in stages

1. After approval, enable only `publish_enabled` through a reviewed change on main. Update the initial-state assertions in [the MSYS2 tests](../tests/scripts/test_ci_msys2.py) and [workflow tests](../tests/scripts/test_ci_workflow.py) with each approved configuration change. Dispatch `bootstrap` once using the command above with `action=bootstrap`. An existing channel blocks bootstrap. Check both seed restorations and record the channel digest.
2. Before setting `ci_source` to `ghcr`, verify anonymous GHCR reads of the channel and both archives, including from fork PRs. Normal CI has no package permissions. When either Windows job runs, `changes` resolves `current` once and validates its JSON with `inspect-channel`. It passes both jobs the same environment ID and recipe, with their respective immutable references, archive hashes and package hashes. [The environment action](../.github/actions/msys2-env/action.yml) fails on missing, inaccessible or corrupt pinned content. A missing ccache permits a rebuild with that same environment.
3. Check main and a small PR for cache reuse, duration and unchanged build proofs. Then enable `schedule_enabled` for Sunday 03:17 JST (Saturday 18:17 UTC). Use `action=update` for an urgent refresh. Both publication and scheduling must be enabled for scheduled updates.

The comparison hashes sorted `pacman -Q` names and versions including transitive dependencies, the profile, MSYSTEM and recipe. Bump `recipe_version` for changes to environment construction. Action revisions are reviewed separately. Equal inventories skip the builds, cache saves and publication. An unreadable channel fails the update.

## Cache capacity and storage

Cache mode preserves `ccache-<preset>-<package_hash>-<compiler_hash>-<cpp_hash>` and the main-only MSYS2 size check. In GHCR mode Windows skips the MSYS2 Actions cache. Its compiler cache key is `ccache-msys2-v2-<preset>-<env_id>-<compiler_hash>-<cpp_hash>`. Use the same Windows runner, compression, workspace `.ccache` and restore prefix through the compiler hash. The pair ID covers both archive hashes and the recipe. Keep it out of Linux keys. Before saving, add the measured compressed sizes of both candidates and the same reserves as main CI for missing caches (such as Node modules) to usage across all refs. A cache on another ref cannot satisfy a main reserve. The decimal 10 GB limit includes 200 MB of headroom. Incomplete or inconsistent API data, active or queued main CI, or insufficient space stops seeding. A separate runner must restore each exact key and find a nonempty main entry in the API.

Normal main CI plans compiler and MSYS2 uploads against 10,000,000,000 bytes. With publication disabled it reserves no weekly capacity and never queries weekly runs. Once enabled, the planner withholds both upload allowances if a weekly workflow on main is active or its status is uncertain. This includes manual validation. The weekly seed checks main CI again immediately before saving. Both sides check `queued`, `in_progress`, `waiting`, `requested` and `pending`. Neither cancels main CI.

With publication enabled, main CI always sets aside `weekly_seed_cap_bytes` (300 MB) in addition to its dynamic reserves, even if the API reports zero weekly runs. Seeding stops if the compressed Release and Control caches together exceed that same cap. If both run lists lag, concurrent grants based on the same usage snapshot still fit within 9.8 GB including usage and dynamic reserves. Other writers can increase usage after measurement.

Disabled schedules skip quietly. Manual `bootstrap`, `update` and `rollback` requests fail when publication is disabled. The publishing path checks the run SHA against the main tip at startup, before each cache save, before staging any registry objects and immediately before switching the tag. Bootstrap and update also recheck both exact, nonempty main cache entries before staging and before the switch. If either has expired on a failed-job rerun, start a fresh run to rebuild both.

The pointer retains the previous two generations by default. Budget for three pairs of compressed archives plus staged or failed candidates. History truncation does not delete registry objects. Review unique run tags and references before separately authorized cleanup, preserving current, retained and in-use digests. No cache deletion is automated. SIL Kit still incurs patch, configure and link time plus compilation on cache misses. Compare those timings with download and storage costs before considering another package. Release artifacts, the gRPC package and source builds stay separate.

## Failure and rollback

Subscribe to Actions failure notifications and inspect the failed job and publication summary. The workflow serializes writers and checks the live digest and generation immediately before tagging. Keep this workflow the only writer. A registry tag has no conditional update here. If `oras tag` times out, check the actual digest and contents with the commands below. Leave scheduling off while investigating repeated failures. When GHCR is unavailable, retry the pinned digest once service returns.

```sh
registry=ghcr.io/rahanahu/vehicle-sil-msys2-ci
digest=$(oras resolve "$registry:current")
printf '%s\n' "$digest"
dir=$(mktemp -d)
oras pull -o "$dir" "$registry@$digest"
python3 -S scripts/ci_msys2.py inspect-channel --current-manifest "$dir/channel.json"
jq '.history[] | {sequence,digest,env_id}' "$dir/channel.json"
```

Compare the digest with the publication summary. A match with the candidate means the switch succeeded. Roll back if necessary. If the base is still current, confirm the main tip and both seeds before rerunning. For any other digest or a failed read, pause publication until the live generation is known.

Choose a retained **channel** digest as `TARGET`. With publication enabled, run the following from main. Both archived environments are checked again. The rollback creates a new generation and keeps the displaced pair in history. Confirm the result with the next Windows CI run.

```sh
gh workflow run msys2-weekly.yml --ref main -f action=rollback -f target_digest="$TARGET"
```
