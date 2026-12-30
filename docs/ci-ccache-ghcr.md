# Compiler cache snapshots in GHCR

[Settings](../.github/ccache-ci.json) · [CI](../.github/workflows/ci.yml) · [Publisher](../.github/workflows/ccache-publish.yml) · [Windows toolchain](ci-msys2-maintenance.md)

With `ccache_source: cache` and `publish_enabled: false`, all nine presets use the existing Actions cache keys, restore prefixes, pruning and budget. CI makes no compiler snapshot registry calls and uploads no candidates. Successful first-attempt main pushes still trigger a short read-only `workflow_run` preflight. It checks main's settings and stops before artifact or registry access. Only the separate serialized writer can obtain `packages: write`.

## Validate and enable

1. Install ccache, gcc, g++ and zstd. Run `python3 -S scripts/ci_ccache_oci.py validate-local` and check `compiler_tested`. It uses temporary directories, verifies two direct hits after restore and one miss after editing a single translation unit. With ORAS 1.3 installed, `python3 -S tests/scripts/test_ci_ccache_oci.py` also exercises publication and rollback in a local OCI layout. For a read-only runner check, dispatch `ccache-publish.yml` on main with `action=validate`.
2. Enable only `publish_enabled` through review. Update the initial-state tests with each settings change. A passing, unfiltered, first-attempt push to canonical main can upload a one-day artifact per preset. The writer verifies the CI workflow ID and path, source run, ancestry, `all checks`, TSan, artifact IDs and metadata. It skips empty batches and superseded runs. For a missed trigger, dispatch `publish-from-run` with the original CI `run_id` while the artifacts remain available.
3. Confirm public visibility. From a clean environment with no registry credentials, verify the single channel and each immutable snapshot. Check all nine presets and repeat from a fork before changing `ccache_source` to `ghcr`.

```sh
registry=ghcr.io/rahanahu/vehicle-sil-ccache-ci
dir=$(mktemp -d)
digest=$(oras resolve "$registry:current")
oras pull -o "$dir" "$registry@$digest"
python3 -S scripts/ci_ccache_oci.py inspect-channel --current-manifest "$dir/channel.json"
jq -r '.presets | to_entries[] | [.key,.value.digest,.value.archive_sha256] | @tsv' "$dir/channel.json" |
while read -r preset ref hash; do
  oras pull -o "$dir/$preset" "$registry@$ref" &&
  python3 -S scripts/ci_ccache_oci.py verify-archive --preset "$preset" \
    --archive "$dir/$preset/ccache.tar.zst" --expected-sha256 "$hash" || exit 1
done
```

## Restore and refresh

CI pins one channel per run. Restore matches preset, OS, architecture, compiler hash, ccache major/minor and format epoch. The C++ input hash records provenance so edits can reuse unchanged objects. Windows also requires the selected MSYS2 source and requested package hash or adopted environment ID. If the adopted weekly pair has no compatible snapshot, Windows may read its Actions seed through the exact environment and compiler prefix. An unadopted pair cannot match. The next eligible push can carry this seed into GHCR. Only ordinary ccache save grants drop to zero. MSYS2, other caches, weekly seeds and the 200 MB safety margin retain their budgets.

An unavailable channel or failed download gives a cold build. Integrity failures discard partial files and suppress the affected candidate. Publication requires positive cacheable calls and a measured zstd size within the preset cap. Refresh on confirmed absence, incompatibility, age of at least five days or misses reaching 5% rounded up and clamped to 20–60. A lookup error alone never proves absence. Actions cache capacity and API failures do not gate GHCR candidates.

## Recovery and retention

The writer reads live `current`, verifies staged objects by digest and replaces only changed presets. It checks main, the publication epoch, source eligibility, live digest and sequence before one tag switch. Bootstrap requires confirmed absence. Keep this workflow the sole writer. After a timeout, compare `oras resolve "$registry:current"` with the summary before retrying. A failed staging step can leave unreferenced versions.

Choose a retained **channel** digest from `jq '.history' "$dir/channel.json"`. Dispatch `rollback` on the main tip with `target_digest` while publishing is enabled. The sequence advances and the highest accepted CI run number stays fixed. To bypass GHCR, restore both initial settings through review. Monitor package storage and unreferenced versions. The default history covers current and two prior channels. Preserve their snapshot digests and any in-flight readers during separately approved cleanup. No registry version or Actions cache is deleted automatically.

### Start a new publication epoch

The writer requires an exact `publish_epoch` match for updates and rollback. To start fresh, first restore `ccache_source: cache` and `publish_enabled: false` on main. Wait for active writers to finish. With separate approval, manually remove only the GHCR `:current` tag and confirm its absence. Increment `publish_epoch` through review, then repeat the bootstrap and anonymous read checks above. Old candidates and rollback history cannot cross this boundary.
