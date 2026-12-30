# Private compiler snapshots in GHCR

[Settings](../.github/ccache-ci.json) · [CI](../.github/workflows/ci.yml) · [Publisher](../.github/workflows/ccache-publish.yml) · [Windows toolchain](ci-msys2-maintenance.md)

The default `ccache_source: cache` and `publish_enabled: false` keep all nine Actions Cache keys, budgets, pruning and save decisions unchanged. CI skips the fetch job and uploads no compiler candidates. The read-only publisher preflight stops before artifact or registry access. The publication epoch starts at 1.

## Access and restore

Keep `ghcr.io/rahanahu/vehicle-sil-ccache-ci` private. Only `ccache-fetch` in CI has package read access. It checks out main without persisting credentials, uses pinned actions and reads the fixed registry with a temporary registry file under `RUNNER_TEMP` (mode 0600, removed on exit and by an always-run cleanup). No PR script or local action runs there. Build jobs receive no package permission. Review changes to workflow definitions as privileged code.

**Artifacts are downloadable by signed-in readers of this public repository.** Only redistribute objects from public build inputs. Keep credentials, personal settings and private sources out of the build. Candidates and relays last one day. Before upload, check object paths and ccache magic, reject links and bound member count, compressed size and expansion. Exclude lock files, temporary files, configuration, statistics and the working tree. Format checks cannot detect secrets embedded in object code.

In GHCR mode, main pushes and same-repository PRs pin one channel per run. Fetch only scheduled compiler presets, skipping documentation, GUI-only, Python-only and configure-only Windows paths. Each relay carries a single verified archive. Check the immutable OCI digest and layer hash at fetch, then the archive SHA-256 and strict tar format before restoring into a fresh directory. Forks and unavailable downloads build with an empty cache. Integrity failures also suppress the affected candidate. The build gates tolerate a skipped or failed fetch.

Match preset, OS, architecture, compiler hash, ccache major/minor and format epoch. Windows also matches the MSYS2 source and requested package hash or adopted environment ID. A compatible weekly seed remains read-only for an adopted pair missing a compatible snapshot. The MSYS2 rollout is independent. For `linux-gcc-control`, PRs use apt gRPC and main uses FetchContent. Only main publishes. Different flags and headers can reduce PR hits.

## Bootstrap and cutover

Run manual actions from the main tip. Keep package visibility, access settings and secrets unchanged.

1. Run `validate` for an isolated local compiler test, or run `python3 -S scripts/ci_ccache_oci.py validate-local` with ccache, GCC and zstd installed.
2. Through review set only `publish_enabled: true`. Update initial-state assertions with each reviewed settings change. While the source is `cache`, an unfiltered first-attempt main push collects all nine inspection candidates even on exact hits or zero misses. Automatic publication stays off. Collection does not establish registry absence.
3. Dispatch `inspect-from-run` with the `source_run_id` of the latest eligible successful first-attempt main CI run (an ancestor of `origin/main` with all 9/9 non-expired candidates) within one day. Check the 9/9 summary, artifact IDs, object counts, compressed and expanded sizes, SHA-256 and source metadata. Inspection has no package permission. Repeat with a new run if a newer eligible main CI run succeeds or candidates expire.
4. Dispatch `bootstrap` with the same `source_run_id`. The serialized writer rechecks the current main tip, epoch, workflow identity, `origin/main` ancestry, first attempt, all checks, TSan, newer eligible successes and all nine candidates before writing. Require authenticated proof of missing `current`. Existing or contradictory state, authorization errors, rate limits and outages stop publication. Verify staged digests, confirm tag absence again, and recheck source eligibility and the `origin/main` tip immediately before switching `:current` once to sequence 1. An irreducible non-atomic window remains between these final checks and the registry tag update; if a race occurs, roll back or republish from the new tip.
5. Run `verify-restore` on Linux and Windows. Both read-only runners fetch real private archives and verify their toolchain identities. Each preset must give two direct hits on the first compile of the C/C++ probes embedded during packing. Editing one unit must give one miss and one hit. A cold build fails this check.
6. After all nine pass, change `ccache_source` to `ghcr` through review. Successful eligible main pushes now update automatically. For a missed trigger use `publish-from-run` with the original `run_id`. Only the serialized publisher has package write access.

## Update policy and transfer estimates

Require valid positive cacheable calls, valid miss counts and measured sizes within the preset cap. Update only on confirmed absence, environment incompatibility, or a changed C/C++ input hash with at least one miss. Compare `cpp_hash` to that preset's last adopted entry, including after cancellations or partial updates. It does not restrict restoration. Keep other digests and timestamps unchanged. Unknown or corrupt state never authorizes publication. Actions Cache keeps its own 5% and five-day rules, MSYS2 and weekly reserves, and 200 MB safety margin.

[Prior pruned measurements](../scripts/ci_cache_policy.py) total 1,047.7 MB for nine presets. The former 5% threshold (20–60 misses) could defer a one-miss edit, and five days alone could refresh about 1.05 GB. Now unchanged compatible inputs cost 0 B in updates even with recurring misses. A shared header change causing misses everywhere could update all nine, about 1.05 GB at those sizes. For selected compressed bytes S, a restore transfers about 3S across fetch and artifact upload/download. Publishing changed bytes U transfers up to about 4U across candidate upload/download, staging and readback, plus U for manual inspection. These estimates exclude retries and metadata.

## Recovery

To stop writes, disable publication. To bypass GHCR, restore both default settings through review. For rollback while enabled, dispatch `rollback` with a retained channel `target_digest` from the main tip. Sequence increases while the accepted CI run number stays at its high-water mark. The epoch must match. After a tag timeout compare the live digest with the run summary before retrying. Monitor storage and unreferenced staged versions. Retain current and two previous channels plus their snapshots and any active readers. Nothing is deleted automatically.
