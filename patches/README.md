# Patches to upstream dependencies

vehicle-sil does not modify the working tree of `external/sil-kit`. A fix or feature that vehicle-sil needs from an
upstream library is kept here as a `git format-patch` file named
`<dependency>/NNNN-<topic>.patch`, applied in file name order.

| Dependency | Patches | Why |
|---|---|---|
| SIL Kit | `sil-kit/0001` | LIN: several dynamic-response slaves on one identifier (`LinSlave`); see "Patches to SIL Kit" in `docs/dependencies.md` |
| SIL Kit | `sil-kit/0002` | CAN: a thread-safe switch to the detailed simulation (the simple CAN network simulator); see "Patches to SIL Kit" in `docs/dependencies.md` |
| SIL Kit | `sil-kit/0003` | Registry: a peer refused for its name does not remove the entry of the participant that has the name (relayed connections keep working); see "Patches to SIL Kit" in `docs/dependencies.md` |
| SIL Kit | `sil-kit/0004` | Network simulation: the announcement of a simulated network is not lost when the simulator's subscriptions complete at the same moment (the simple CAN network simulator); see "Patches to SIL Kit" in `docs/dependencies.md` |
| SIL Kit | `sil-kit/0005` | Registry: a participant whose connection is already closed is not advertised to a joining participant (the join no longer times out); see "Patches to SIL Kit" in `docs/dependencies.md` |
| SIL Kit | `sil-kit/0006` | Lifecycle: a participant that entered Error while its start waited for replies or subscriptions stays in Error (a participant that the run does not require no longer takes part or holds the virtual time); see "Patches to SIL Kit" in `docs/dependencies.md` |
| SIL Kit | `sil-kit/0007` | Lifecycle (C++ API): the thread that `StartLifecycle()` starts to wait for the end of the lifecycle is joined, not detached (with MinGW, a resident launcher no longer keeps one more handle after each run); see "Patches to SIL Kit" in `docs/dependencies.md` |
| SIL Kit | `sil-kit/0008` | Network simulation: exposes `(participantName, controllerName, networkName)` metadata for a `ControllerDescriptor` via `INetworkSimulator::GetControllerMetadata`; see "Patches to SIL Kit" in `docs/dependencies.md` |
| SIL Kit | `sil-kit/0009` | System controller: destroys the participant before `SilKitController` so VAsio I/O callbacks do not read destroyed controller state on teardown (`launch_can_monitor.coordinated_sync` under ASan); see "Patches to SIL Kit" in `docs/dependencies.md` |
| SIL Kit | `sil-kit/0010` | Time synchronization: the removal of a synchronized participant reads the time sync policy under its mutex, so it does not race with `StartLifecycle()` (`launch_run.manual_stranger` under TSan); see "Patches to SIL Kit" in `docs/dependencies.md` |
| SIL Kit | `sil-kit/0011` | Time synchronization: resolves hop-on against the minimum known non-negative peer time before announcing the first step and resends announced-but-unexecuted steps on peer discovery (prevents `0 ms` past-stamped frames or `10 ms` skips at a 1-period boundary); see "Patches to SIL Kit" in `docs/dependencies.md` |
| SIL Kit | `sil-kit/0012` | Network simulation / VAsio: serializes `SimulatedNetworkRouter` target-controller sends and removals with deferred endpoint retirement, and tracks removed remote receivers per transmitter so disconnected targets drop cleanly while never-registered targets still throw `SilKitError`; see "Patches to SIL Kit" in `docs/dependencies.md` |

`cmake/VehicleSilDependencies.cmake` copies a submodule that has patches into
the build tree, applies the patches to the copy and builds the copy.

## Rules

Every patch

- is one upstream commit of a series on the pinned submodule commit, in the
  upstream code style, with the upstream tests that reproduce the problem or
  cover the feature. The series applies in order: a patch may depend on
  earlier ones (code or test context), so submitting one upstream means
  rebasing it on upstream's main;
- comes with a test in this repository that fails without it, when vehicle-sil
  relies on its behaviour;
- has an entry in `docs/dependencies.md` that says why vehicle-sil needs it and
  whether it was reported upstream.

Remove a patch when the submodule is updated to an upstream commit that
contains it.

## Creating or updating the patches

The pinned commit is the tag `v5.0.9`, the upstream style is its
`.clang-format`, and the upstream tests are built with
`-DSILKIT_BUILD_TESTS=ON` (`SilKitUnitTests`, `SilKitIntegrationTests`).

Work in a separate clone, not in the submodule:

```sh
git clone external/sil-kit <work>
cd <work>
git checkout -b vehicle-sil-patches v5.0.9
git submodule update --init                       # SIL Kit's third-party submodules
git am <vehicle-sil>/patches/sil-kit/*.patch      # the current series
# edit, commit (one commit per patch), run the upstream tests:
#   cmake -B build -DSILKIT_BUILD_TESTS=ON && cmake --build build && ctest --test-dir build
# format like upstream: clang-format (.clang-format)
git format-patch --zero-commit --no-signature v5.0.9..vehicle-sil-patches \
  -o <vehicle-sil>/patches/sil-kit
```

Delete the old patch files first when the series changes, so that no stale
patch stays behind.
