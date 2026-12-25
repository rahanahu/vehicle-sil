"""Real parent-child integration tests for DirectXlOwner against `vehicle_sil_diagnostic_xl_on_fake`."""

from __future__ import annotations

import asyncio
from collections.abc import Mapping
import os
from pathlib import Path
import signal
import sys
import time

import pytest
from conftest import REPOSITORY, children, scaled

from vehicle_sil_gui import process
from vehicle_sil_gui.direct_xl import (
    DirectXlDiagnosticResult,
    DirectXlOwner,
    DirectXlRow,
    DirectXlSelection,
    DirectXlStopResult,
    MONITOR_UNAVAILABLE_CODE,
    VIRTUAL_BUS_CROSSTALK_CODE,
)

POSIX = sys.platform != "win32"


def _derive_stop_all_complete(results: tuple[DirectXlStopResult, ...] | list[DirectXlStopResult]) -> bool:
    """Canonical `stop-all` `complete` rule: confirmed termination and resource release across all targets."""
    return all(r.release == "released" for r in results)


SEL_A1 = DirectXlSelection(
    value="virtual:1",
    target="virtual",
    number=1,
    hw_type=100,
    hw_index=0,
    serial=0,
    hw_channel=0,
    selection_basis="basis-a1",
)
SEL_A2 = DirectXlSelection(
    value="virtual:2",
    target="virtual",
    number=2,
    hw_type=100,
    hw_index=0,
    serial=0,
    hw_channel=1,
    selection_basis="basis-a2",
)
SEL_P1 = DirectXlSelection(
    value="physical:1",
    target="physical",
    number=1,
    hw_type=200,
    hw_index=0,
    serial=12345,
    hw_channel=0,
    selection_basis="basis-p1",
)
ROW_DIAG = DirectXlRow(peer="Diag", origin="vehicle")


def _newest_direct_xl_source_mtime(repo_root: Path) -> float:
    """Returns the newest mtime across C++ sources backing `vehicle_sil_diagnostic_xl_on_fake`."""
    newest = 0.0
    for rel_dir in ("examples/diagnostic", "bridges/vector-xl"):
        src_dir = repo_root / rel_dir
        if not src_dir.is_dir():
            continue
        for entry in src_dir.rglob("*"):
            try:
                if entry.is_file():
                    newest = max(newest, entry.stat().st_mtime)
            except OSError:
                continue
    return newest


def _find_fake_diagnostic_xl(
    *,
    env: Mapping[str, str] | None = None,
    repo_root: Path = REPOSITORY,
    windows: bool | None = None,
) -> Path | None:
    """Resolves `vehicle_sil_diagnostic_xl_on_fake` strictly from explicit env/launcher or fresh local builds.

    - When `VEHICLE_SIL_DIAGNOSTIC_XL_ON_FAKE` is set, requires that exact binary (`pytest.fail` if missing).
    - When `VEHICLE_SIL_GUI_LAUNCHER` is set, resolves strictly from `<launcher_build_dir>/tests/vector_xl/`
      and calls `pytest.fail` if missing (never skipping or falling back across presets).
    - Only when neither env var is set, picks the newest non-stale `build/*/tests/vector_xl/` binary (newer than
      `examples/diagnostic/*` and `bridges/vector-xl/*`), or returns `None` when no fresh C++ build is present.
    """
    eff_env = os.environ if env is None else env
    is_win = (os.name == "nt" or sys.platform == "win32") if windows is None else windows
    binary_name = f"vehicle_sil_diagnostic_xl_on_fake{'.exe' if is_win else ''}"

    raw_explicit = eff_env.get("VEHICLE_SIL_DIAGNOSTIC_XL_ON_FAKE")
    if raw_explicit is not None and raw_explicit != "":
        explicit = raw_explicit.strip()
        if not explicit:
            pytest.fail("VEHICLE_SIL_DIAGNOSTIC_XL_ON_FAKE is set to whitespace without a binary path")
        candidate = Path(explicit)
        if not candidate.is_file():
            pytest.fail(f"VEHICLE_SIL_DIAGNOSTIC_XL_ON_FAKE points to missing binary: {candidate}")
        return candidate

    raw_launcher = eff_env.get("VEHICLE_SIL_GUI_LAUNCHER")
    if raw_launcher is not None and raw_launcher.strip():
        launcher_path = Path(raw_launcher.strip()).resolve()
        if len(launcher_path.parents) < 3:
            pytest.fail(
                f"VEHICLE_SIL_GUI_LAUNCHER={raw_launcher!r} does not reside under <build_dir>/tools/launch/"
            )
        build_dir = launcher_path.parents[2]
        sibling = build_dir / "tests" / "vector_xl" / binary_name
        if not sibling.is_file():
            pytest.fail(
                f"VEHICLE_SIL_GUI_LAUNCHER={raw_launcher!r} requires matching {sibling}, which does not exist"
            )
        return sibling

    build_root = repo_root / "build"
    if not build_root.is_dir():
        return None

    min_mtime = _newest_direct_xl_source_mtime(repo_root)
    preferred_presets = (
        "linux-gcc-debug",
        "linux-gcc-release",
        "linux-gcc-control",
        "linux-clang-debug",
        "linux-clang-tsan",
        "windows-mingw-debug",
        "windows-mingw-release",
        "windows-mingw-control",
    )
    seen: set[Path] = set()
    fresh: list[tuple[float, Path]] = []
    preset_dirs = [build_root / p for p in preferred_presets] + sorted(build_root.iterdir())
    for preset_dir in preset_dirs:
        candidate = preset_dir / "tests" / "vector_xl" / binary_name
        if candidate in seen or not candidate.is_file():
            continue
        seen.add(candidate)
        try:
            mtime = candidate.stat().st_mtime
        except OSError:
            continue
        if mtime >= min_mtime:
            fresh.append((mtime, candidate))
    if not fresh:
        return None
    return max(fresh, key=lambda item: item[0])[1]


def _require_fake_diagnostic_xl(
    *,
    env: Mapping[str, str] | None = None,
    repo_root: Path = REPOSITORY,
    windows: bool | None = None,
) -> Path:
    """Returns the verified `vehicle_sil_diagnostic_xl_on_fake` binary or skips cleanly only when unconfigured."""
    found = _find_fake_diagnostic_xl(env=env, repo_root=repo_root, windows=windows)
    if found is None:
        pytest.skip("no fresh compiled vehicle_sil_diagnostic_xl_on_fake found under build/")
    return found



def test_real_fake_diagnostic_xl_binary_resolution_rules(tmp_path: Path) -> None:
    """Verifies strict explicit/launcher resolution (`pytest.fail` on missing) and staleness filtering."""
    from _pytest.outcomes import Failed, Skipped

    fake_repo = tmp_path / "repo"
    src_diag = fake_repo / "examples" / "diagnostic"
    src_bridge = fake_repo / "bridges" / "vector-xl"
    src_diag.mkdir(parents=True)
    src_bridge.mkdir(parents=True)
    diag_cpp = src_diag / "diagnostic_xl_runner.cpp"
    bridge_cpp = src_bridge / "xl_driver.cpp"
    diag_cpp.write_text("// diag\n", encoding="utf-8")
    bridge_cpp.write_text("// bridge\n", encoding="utf-8")
    os.utime(diag_cpp, (2000.0, 2000.0))
    os.utime(bridge_cpp, (2100.0, 2100.0))

    # 1. Neither env var set and no `build/` -> skips cleanly.
    with pytest.raises(Skipped):
        _require_fake_diagnostic_xl(env={}, repo_root=fake_repo, windows=False)

    # Create a stale debug binary (older than `bridges/vector-xl/xl_driver.cpp`) and a fresh control binary.
    stale_bin = fake_repo / "build" / "linux-gcc-debug" / "tests" / "vector_xl" / "vehicle_sil_diagnostic_xl_on_fake"
    stale_bin.parent.mkdir(parents=True)
    stale_bin.write_bytes(b"stale")
    os.utime(stale_bin, (1900.0, 1900.0))

    # Stale-only local build is rejected (skips cleanly rather than executing a stale binary).
    with pytest.raises(Skipped):
        _require_fake_diagnostic_xl(env={}, repo_root=fake_repo, windows=False)

    fresh_bin = fake_repo / "build" / "linux-gcc-control" / "tests" / "vector_xl" / "vehicle_sil_diagnostic_xl_on_fake"
    fresh_bin.parent.mkdir(parents=True)
    fresh_bin.write_bytes(b"fresh")
    os.utime(fresh_bin, (2200.0, 2200.0))
    assert _require_fake_diagnostic_xl(env={}, repo_root=fake_repo, windows=False) == fresh_bin

    # 2. `VEHICLE_SIL_DIAGNOSTIC_XL_ON_FAKE` set: exact file required; missing or whitespace MUST fail (never fallback!).
    explicit_bin = tmp_path / "custom_bin"
    explicit_bin.write_bytes(b"custom")
    assert (
        _require_fake_diagnostic_xl(
            env={"VEHICLE_SIL_DIAGNOSTIC_XL_ON_FAKE": str(explicit_bin)},
            repo_root=fake_repo,
            windows=False,
        )
        == explicit_bin
    )
    for bad_explicit in (str(tmp_path / "does_not_exist"), "   "):
        with pytest.raises(Failed):
            _require_fake_diagnostic_xl(
                env={"VEHICLE_SIL_DIAGNOSTIC_XL_ON_FAKE": bad_explicit},
                repo_root=fake_repo,
                windows=False,
            )

    # 3. `VEHICLE_SIL_GUI_LAUNCHER` set: resolves strictly from `<launcher_build_dir>/tests/vector_xl/` (including `.exe`
    #    on Windows) and MUST fail (never cross-preset fallback to `fresh_bin` and never skip!) when missing.
    control_launcher = fake_repo / "build" / "linux-gcc-control" / "tools" / "launch" / "vehicle_sil_launch"
    control_launcher.parent.mkdir(parents=True)
    control_launcher.write_bytes(b"launcher")
    assert (
        _require_fake_diagnostic_xl(
            env={"VEHICLE_SIL_GUI_LAUNCHER": str(control_launcher)},
            repo_root=fake_repo,
            windows=False,
        )
        == fresh_bin
    )

    missing_sibling_launcher = fake_repo / "build" / "linux-clang-debug" / "tools" / "launch" / "vehicle_sil_launch"
    missing_sibling_launcher.parent.mkdir(parents=True)
    missing_sibling_launcher.write_bytes(b"launcher-without-fake-xl")
    with pytest.raises(Failed):
        _require_fake_diagnostic_xl(
            env={"VEHICLE_SIL_GUI_LAUNCHER": str(missing_sibling_launcher)},
            repo_root=fake_repo,
            windows=False,
        )

    win_build = fake_repo / "build" / "windows-mingw-control"
    win_launcher = win_build / "tools" / "launch" / "vehicle_sil_launch.exe"
    win_fake_xl = win_build / "tests" / "vector_xl" / "vehicle_sil_diagnostic_xl_on_fake.exe"
    win_launcher.parent.mkdir(parents=True)
    win_fake_xl.parent.mkdir(parents=True)
    win_launcher.write_bytes(b"MZ")
    with pytest.raises(Failed):
        _require_fake_diagnostic_xl(
            env={"VEHICLE_SIL_GUI_LAUNCHER": str(win_launcher)},
            repo_root=fake_repo,
            windows=True,
        )
    win_fake_xl.write_bytes(b"MZ")
    assert (
        _require_fake_diagnostic_xl(
            env={"VEHICLE_SIL_GUI_LAUNCHER": str(win_launcher)},
            repo_root=fake_repo,
            windows=True,
        )
        == win_fake_xl
    )


# ---------------------------------------------------------------- 4. Real Parent-Child Integration (`vehicle_sil_diagnostic_xl_on_fake`)


_FAKE_XL_ENV_KEYS = (
    "VEHICLE_SIL_FAKE_XL_FAIL_OPEN",
    "VEHICLE_SIL_FAKE_XL_IGNORE_CHANNEL_MODE",
    "VEHICLE_SIL_FAKE_XL_ECHO",
    "VEHICLE_SIL_FAKE_XL_LOSE_DEVICE_AFTER_MS",
    "VEHICLE_SIL_FAKE_XL_BUS_OFF_AFTER_MS",
    "VEHICLE_SIL_FAKE_XL_REFUSE_CHIP_STATE",
    "VEHICLE_SIL_FAKE_XL_CHANNELS",
)


@pytest.fixture
def clean_fake_xl_env(monkeypatch: pytest.MonkeyPatch) -> pytest.MonkeyPatch:
    for key in _FAKE_XL_ENV_KEYS:
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("VEHICLE_SIL_FAKE_DEVICE_SCOPE", f"test-direct-xl-{os.getpid()}-{time.monotonic_ns()}")
    return monkeypatch


@pytest.mark.parametrize("use_stdin_eof_stop", [False, True], ids=["posix-sigterm", "dedicated-stdin-eof"])
def test_real_fake_xl_normal_timeout_stays_running_stops_cleanly_and_reopens(
    clean_fake_xl_env: pytest.MonkeyPatch,
    use_stdin_eof_stop: bool,
) -> None:
    fake_bin = _require_fake_diagnostic_xl()

    async def scenario() -> None:
        owner = DirectXlOwner(instance="G-real-normal", use_stdin_eof_stop=use_stdin_eof_stop)
        d1 = owner.start(ROW_DIAG, fake_bin, SEL_A1)
        assert await d1.wait_ready(timeout_s=scaled(10.0)) is True
        diag1 = await d1.wait_diagnostic(timeout_s=scaled(10.0))
        assert diag1 == DirectXlDiagnosticResult(outcome="timed_out", correlation=1, correlation_hex="0x01")
        snap1 = owner.snapshot(d1.target)
        assert snap1 is not None and snap1.state == "running"
        assert snap1.monitor_unavailable is None and snap1.notices == ()

        res1 = await owner.stop(d1.target, timeout_s=scaled(10.0))
        assert res1.request == "sent"
        assert res1.release == "released"
        assert res1.exit_code == 0
        assert res1.force_kill_attempted is False
        assert res1.diagnostic_result == diag1
        assert owner.reserved_channels() == frozenset()

        # Immediate re-open on the exact same row and channel succeeds cleanly!
        d2 = owner.start(ROW_DIAG, fake_bin, SEL_A1)
        assert d2.target == "D2"
        assert await d2.wait_ready(timeout_s=scaled(10.0)) is True
        diag2 = await d2.wait_diagnostic(timeout_s=scaled(10.0))
        assert diag2 == DirectXlDiagnosticResult(outcome="timed_out", correlation=1, correlation_hex="0x01")
        res2 = await owner.stop(d2.target, timeout_s=scaled(10.0))
        assert res2.release == "released" and res2.exit_code == 0

    asyncio.run(scenario())


def test_real_fake_xl_echo_succeeded_monitor_unavailable_runtime_fault_and_preopen_mismatch(
    clean_fake_xl_env: pytest.MonkeyPatch,
) -> None:
    fake_bin = _require_fake_diagnostic_xl()

    async def scenario() -> None:
        owner = DirectXlOwner(instance="G-real-matrix", use_stdin_eof_stop=True)

        # 1. `VEHICLE_SIL_FAKE_XL_ECHO=0` -> `[diagnostic] result=succeeded correlation=0x01` -> clean stop & re-open.
        clean_fake_xl_env.setenv("VEHICLE_SIL_FAKE_XL_ECHO", "0")
        d_echo1 = owner.start(ROW_DIAG, fake_bin, SEL_A1)
        assert await d_echo1.wait_ready(timeout_s=scaled(10.0)) is True
        diag_echo1 = await d_echo1.wait_diagnostic(timeout_s=scaled(10.0))
        assert diag_echo1 == DirectXlDiagnosticResult(outcome="succeeded", correlation=1, correlation_hex="0x01")
        assert d_echo1.snapshot().state == "running" and d_echo1.snapshot().monitor_unavailable is None
        res_echo1 = await owner.stop(d_echo1.target, timeout_s=scaled(10.0))
        assert res_echo1.release == "released" and res_echo1.exit_code == 0

        d_echo2 = owner.start(ROW_DIAG, fake_bin, SEL_A1)
        assert await d_echo2.wait_ready(timeout_s=scaled(10.0)) is True
        assert await d_echo2.wait_diagnostic(timeout_s=scaled(10.0)) == diag_echo1
        assert (await owner.stop(d_echo2.target, timeout_s=scaled(10.0))).exit_code == 0
        clean_fake_xl_env.delenv("VEHICLE_SIL_FAKE_XL_ECHO", raising=False)

        # 2. Initial monitor-unavailable (`VEHICLE_SIL_FAKE_XL_REFUSE_CHIP_STATE=1`):
        #    reported once with XL status reason, stays running (non-fatal), stops cleanly with exit 0,
        #    and subsequent normal run reports 0 monitor-unavailable notices.
        clean_fake_xl_env.setenv("VEHICLE_SIL_FAKE_XL_REFUSE_CHIP_STATE", "1")
        d_mon = owner.start(ROW_DIAG, fake_bin, SEL_A1)
        assert await d_mon.wait_ready(timeout_s=scaled(10.0)) is True
        mon_reason = await d_mon.wait_monitor_unavailable(timeout_s=scaled(10.0))
        assert mon_reason is not None and "xlCanRequestChipState" in mon_reason
        diag_mon = await d_mon.wait_diagnostic(timeout_s=scaled(10.0))
        assert diag_mon == DirectXlDiagnosticResult(outcome="timed_out", correlation=1, correlation_hex="0x01")
        mon_snap = d_mon.snapshot()
        assert mon_snap.state == "running"
        assert [n.code for n in mon_snap.notices] == [MONITOR_UNAVAILABLE_CODE]
        res_mon = await owner.stop(d_mon.target, timeout_s=scaled(10.0))
        assert res_mon.release == "released" and res_mon.exit_code == 0
        assert res_mon.monitor_unavailable == mon_reason
        clean_fake_xl_env.delenv("VEHICLE_SIL_FAKE_XL_REFUSE_CHIP_STATE", raising=False)

        d_mon_recover = owner.start(ROW_DIAG, fake_bin, SEL_A1)
        assert await d_mon_recover.wait_ready(timeout_s=scaled(10.0)) is True
        assert await d_mon_recover.wait_diagnostic(timeout_s=scaled(10.0)) is not None
        assert d_mon_recover.snapshot().monitor_unavailable is None
        assert (await owner.stop(d_mon_recover.target, timeout_s=scaled(10.0))).exit_code == 0

        # 3. Post-timeout runtime `Fault` (`VEHICLE_SIL_FAKE_XL_LOSE_DEVICE_AFTER_MS` on `physical:1`):
        #    preserves prior `timed_out` diagnostic result AND records Fault reason + exit 1 -> reaps -> recovery!
        lose_after_ms = max(400, int(scaled(0.5) * 1000))
        clean_fake_xl_env.setenv("VEHICLE_SIL_FAKE_XL_LOSE_DEVICE_AFTER_MS", str(lose_after_ms))
        d_fault = owner.start(ROW_DIAG, fake_bin, SEL_P1)
        assert await d_fault.wait_ready(timeout_s=scaled(10.0)) is True
        closed_fault = await d_fault.wait_closed(timeout_s=scaled(15.0))
        assert closed_fault.released is True
        assert closed_fault.state == "failed"
        assert closed_fault.terminal_reason == "runtime-fault"
        assert closed_fault.exit_code == 1
        assert closed_fault.diagnostic_result == DirectXlDiagnosticResult(
            outcome="timed_out",
            correlation=1,
            correlation_hex="0x01",
        )
        assert closed_fault.fault_reason is not None and "device removed" in closed_fault.fault_reason
        assert closed_fault.monitor_unavailable is None
        clean_fake_xl_env.delenv("VEHICLE_SIL_FAKE_XL_LOSE_DEVICE_AFTER_MS", raising=False)

        # Next normal Start on `physical:1` succeeds cleanly!
        d_phys_ok = owner.start(ROW_DIAG, fake_bin, SEL_P1)
        assert await d_phys_ok.wait_ready(timeout_s=scaled(10.0)) is True
        assert (await owner.stop(d_phys_ok.target, timeout_s=scaled(10.0))).exit_code == 0

        # 4. Pre-open channel mismatch (`--expect-xl` serial mismatch) AND driver open failure
        #    (`VEHICLE_SIL_FAKE_XL_FAIL_OPEN=1`): exit 3, 0 `ready`, reaps immediately without waiting for 30s start
        #    timeout, and next valid Start on the same row & channel succeeds!
        wrong_serial_p1 = DirectXlSelection(
            value="physical:1",
            target="physical",
            number=1,
            hw_type=200,
            hw_index=0,
            serial=99999,
            hw_channel=0,
            selection_basis="stale-serial-basis",
        )
        t0 = time.monotonic()
        d_mismatch = owner.start(ROW_DIAG, fake_bin, wrong_serial_p1, start_timeout_s=30.0)
        assert await d_mismatch.wait_ready(timeout_s=scaled(10.0)) is False
        closed_mismatch = await d_mismatch.wait_closed(timeout_s=scaled(10.0))
        assert (time.monotonic() - t0) < scaled(10.0)
        assert closed_mismatch.ready is False
        assert closed_mismatch.exit_code == 3
        assert closed_mismatch.terminal_reason == "setup-failed"
        assert closed_mismatch.error is not None and "re-select" in closed_mismatch.error

        clean_fake_xl_env.setenv("VEHICLE_SIL_FAKE_XL_FAIL_OPEN", "1")
        t1 = time.monotonic()
        d_no_drv = owner.start(ROW_DIAG, fake_bin, SEL_A1, start_timeout_s=30.0)
        assert await d_no_drv.wait_ready(timeout_s=scaled(10.0)) is False
        closed_no_drv = await d_no_drv.wait_closed(timeout_s=scaled(10.0))
        assert (time.monotonic() - t1) < scaled(10.0)
        assert closed_no_drv.ready is False
        assert closed_no_drv.exit_code == 3
        assert closed_no_drv.terminal_reason == "setup-failed"
        clean_fake_xl_env.delenv("VEHICLE_SIL_FAKE_XL_FAIL_OPEN", raising=False)

        d_final_ok = owner.start(ROW_DIAG, fake_bin, SEL_A1)
        assert await d_final_ok.wait_ready(timeout_s=scaled(10.0)) is True
        assert (await owner.stop(d_final_ok.target, timeout_s=scaled(10.0))).exit_code == 0

    asyncio.run(scenario())


def test_real_fake_xl_multi_instance_virtual_bus_crosstalk_and_fault_stop_race(
    clean_fake_xl_env: pytest.MonkeyPatch,
) -> None:
    """Runs concurrent real `vehicle_sil_diagnostic_xl_on_fake` processes on the same virtual `(hw_type, hw_index)`
    (plus an isolated physical channel) verifying crosstalk notice lifecycle and real device-fault vs stop race."""
    fake_bin = _require_fake_diagnostic_xl()

    async def scenario() -> None:
        owner = DirectXlOwner(instance="G-real-crosstalk", use_stdin_eof_stop=True)
        row_a = DirectXlRow(peer="DiagA", origin="vehicle")
        row_b = DirectXlRow(peer="DiagB", origin="vehicle")
        row_p = DirectXlRow(peer="DiagPhys", origin="vehicle")

        da = owner.start(row_a, fake_bin, SEL_A1)
        db = owner.start(row_b, fake_bin, SEL_A2)
        dp = owner.start(row_p, fake_bin, SEL_P1)

        # Crosstalk notice is present on both virtual-bus siblings immediately and throughout running,
        # while the physical-channel peer has 0 crosstalk notices.
        assert da.snapshot().virtual_bus_crosstalk is True
        assert db.snapshot().virtual_bus_crosstalk is True
        assert dp.snapshot().virtual_bus_crosstalk is False
        assert await da.wait_ready(timeout_s=scaled(10.0)) is True
        assert await db.wait_ready(timeout_s=scaled(10.0)) is True
        assert await dp.wait_ready(timeout_s=scaled(10.0)) is True
        assert [n.code for n in da.snapshot().notices] == [VIRTUAL_BUS_CROSSTALK_CODE]
        assert [n.code for n in db.snapshot().notices] == [VIRTUAL_BUS_CROSSTALK_CODE]
        assert dp.snapshot().notices == ()

        # Stop `DiagB` -> crosstalk notice clears immediately from `DiagA` while `DiagA` stays `running`!
        stop_b = await owner.stop(db.target, timeout_s=scaled(10.0))
        assert stop_b.release == "released" and stop_b.exit_code == 0
        assert da.snapshot().state == "running"
        assert da.snapshot().virtual_bus_crosstalk is False
        assert da.snapshot().notices == ()

        stop_rest = await owner.stop_all(timeout_s=scaled(10.0))
        assert len(stop_rest) == 2 and _derive_stop_all_complete(stop_rest) is True

        # Real `vehicle_sil_diagnostic_xl_on_fake` device-loss Fault (`exit 1`) overlapping `request_stop()`
        # at the moment `stderr` receives `"device removed"` (before `process_exited` fires):
        fault_stop_fired = False

        async def intercept_spawner(
            argv: list[str],
            cwd: str | os.PathLike[str] | None,
            stdin: bool,
            no_window: bool,
        ) -> asyncio.subprocess.Process:
            proc_obj = await process.start(argv, cwd, stdin=stdin, no_window=no_window)
            assert proc_obj.stderr is not None
            orig_read = proc_obj.stderr.read

            async def hooked_read(n: int = -1) -> bytes:
                nonlocal fault_stop_fired
                chunk = await orig_read(n)
                if not fault_stop_fired and b"device removed" in chunk:
                    fault_stop_fired = True
                    owner_race.request_stop("D1", reason="stop-during-device-loss")
                return chunk

            proc_obj.stderr.read = hooked_read  # type: ignore[method-assign]
            return proc_obj

        clean_fake_xl_env.setenv("VEHICLE_SIL_FAKE_XL_LOSE_DEVICE_AFTER_MS", str(max(400, int(scaled(0.5) * 1000))))
        for use_eof_race in (True, False):
            fault_stop_fired = False
            owner_race = DirectXlOwner(
                instance=f"G-real-fault-race-{int(use_eof_race)}",
                spawner=intercept_spawner,
                use_stdin_eof_stop=use_eof_race,
            )
            d_race = owner_race.start(ROW_DIAG, fake_bin, SEL_P1)
            assert await d_race.wait_ready(timeout_s=scaled(10.0)) is True
            closed_race = await d_race.wait_closed(timeout_s=scaled(15.0))
            obs_race = await owner_race.observe(d_race.target, timeout_s=scaled(2.0))
            assert fault_stop_fired is True
            if use_eof_race or not POSIX:
                assert closed_race.exit_code == 1
            else:
                assert closed_race.exit_code in (1, -signal.SIGTERM)
            assert closed_race.state == "failed"
            assert closed_race.terminal_reason == "runtime-fault"
            assert closed_race.fault_reason is not None and "device removed" in closed_race.fault_reason
            assert obs_race.reason == "runtime-fault"
            assert obs_race.error is not None and "device removed" in obs_race.error

        # Pre-`ready` real C++ device-loss `exit 1` (`VEHICLE_SIL_FAKE_XL_LOSE_DEVICE_AFTER_MS=1`) overlapping
        # mid-spawn `begin_stop()` preserves `state="failed", terminal_reason="exited-before-ready"` and stderr error:
        clean_fake_xl_env.setenv("VEHICLE_SIL_FAKE_XL_LOSE_DEVICE_AFTER_MS", "1")
        pre_exited_ev, pre_release_ev = asyncio.Event(), asyncio.Event()

        async def delayed_real_spawner(
            argv: list[str],
            cwd: str | os.PathLike[str] | None,
            stdin: bool,
            no_window: bool,
        ) -> asyncio.subprocess.Process:
            proc_obj = await process.start(argv, cwd, stdin=stdin, no_window=no_window)
            await process.wait_exit(proc_obj)
            pre_exited_ev.set()
            await pre_release_ev.wait()
            return proc_obj

        ow_pre_real = DirectXlOwner(instance="G-real-preready-fault", spawner=delayed_real_spawner, use_stdin_eof_stop=False)
        d_pre_real = ow_pre_real.start(ROW_DIAG, fake_bin, SEL_P1)
        await asyncio.wait_for(pre_exited_ev.wait(), timeout=scaled(10.0))
        h_pre_real = ow_pre_real.begin_stop(d_pre_real.target, reason="mid-spawn-stop")
        pre_release_ev.set()
        res_pre_real = await h_pre_real.wait(scaled(10.0))
        snap_pre_real = d_pre_real.snapshot()
        assert snap_pre_real.exit_code == 1
        assert res_pre_real.request == "already-ending"
        assert res_pre_real.release == "released"
        assert res_pre_real.reason == "exited-before-ready"
        assert snap_pre_real.state == "failed"
        assert snap_pre_real.terminal_reason == "exited-before-ready"
        assert snap_pre_real.error is not None and "device removed" in snap_pre_real.error
        assert res_pre_real.error == snap_pre_real.error

        # Real unmocked `pidfd` / `/proc/<pid>/stat` + `kill_all()` race against post-diagnostic C++ device-loss `exit 1`:
        # When the kernel child has already exited 1 (zombie / pre-callback reap) before asyncio reads buffered `stderr`
        # or processes `waitpid`, `owner.kill_all()` MUST still drain the buffered device-loss fault line and classify
        # as `runtime-fault` with `force_kill_succeeded=False` (never `ended` / `force-stopped` / `error=None`), then
        # allow clean reopen! Falls back to `/proc/<pid>/stat` when `os.pidfd_open` is absent on portable Linux Python.
        if POSIX and (hasattr(os, "pidfd_open") or Path("/proc/self/stat").is_file()):
            import select
            import time

            clean_fake_xl_env.setenv("VEHICLE_SIL_FAKE_XL_LOSE_DEVICE_AFTER_MS", str(max(400, int(scaled(0.5) * 1000))))
            for emergency in (False, True):
                ow_pidfd = DirectXlOwner(instance=f"G-real-pidfd-{int(emergency)}")
                d_pidfd = ow_pidfd.start(ROW_DIAG, fake_bin, SEL_P1)
                try:
                    assert await d_pidfd.wait_ready(timeout_s=scaled(10.0)) is True
                    diag_pidfd = await d_pidfd.wait_diagnostic(timeout_s=scaled(10.0))
                    assert diag_pidfd == DirectXlDiagnosticResult(
                        outcome="timed_out", correlation=1, correlation_hex="0x01"
                    )
                    if emergency:
                        proc_real = d_pidfd._record.proc
                        assert proc_real is not None
                        if hasattr(os, "pidfd_open"):
                            pfd = os.pidfd_open(proc_real.pid)
                            try:
                                readable, _, _ = select.select([pfd], [], [], scaled(10.0))
                                assert readable
                                assert proc_real.returncode is None
                                ow_pidfd.kill_all()
                            finally:
                                os.close(pfd)
                        else:
                            stat_path = Path(f"/proc/{proc_real.pid}/stat")
                            deadline = time.monotonic() + scaled(10.0)
                            observed_exit = False
                            while time.monotonic() < deadline:
                                try:
                                    txt = stat_path.read_text(encoding="utf-8")
                                except FileNotFoundError:
                                    observed_exit = True
                                    break
                                rparen = txt.rfind(")")
                                if rparen > 0 and txt[rparen + 2 : rparen + 3] == "Z":
                                    observed_exit = True
                                    break
                                time.sleep(0.0005)
                            assert observed_exit, "timed out waiting for fake-XL child kernel exit"
                            assert proc_real.returncode is None
                            ow_pidfd.kill_all()
                    snap_pidfd = await d_pidfd.wait_closed(timeout_s=scaled(10.0))
                    assert snap_pidfd.released is True
                    assert snap_pidfd.exit_code == 1
                    assert snap_pidfd.force_kill_attempted is emergency
                    assert snap_pidfd.force_kill_succeeded is (False if emergency else None)
                    assert snap_pidfd.state == "failed"
                    assert snap_pidfd.terminal_reason == "runtime-fault"
                    assert snap_pidfd.diagnostic_result == diag_pidfd
                    assert snap_pidfd.error is not None and "device lost (fake)" in snap_pidfd.error
                    assert snap_pidfd.fault_reason == snap_pidfd.error
                finally:
                    if not d_pidfd.snapshot().released:
                        ow_pidfd.kill_all()
                        await d_pidfd.wait_closed(timeout_s=scaled(5.0))

            clean_fake_xl_env.delenv("VEHICLE_SIL_FAKE_XL_LOSE_DEVICE_AFTER_MS", raising=False)
            ow_reopen = DirectXlOwner(instance="G-real-pidfd-reopen")
            d_reopen = ow_reopen.start(ROW_DIAG, fake_bin, SEL_P1)
            assert await d_reopen.wait_ready(timeout_s=scaled(10.0)) is True
            assert (await ow_reopen.stop(d_reopen.target, timeout_s=scaled(10.0))).exit_code == 0

    asyncio.run(scenario())


def test_real_fake_xl_repeated_lifecycle_no_fd_child_or_task_leaks(
    clean_fake_xl_env: pytest.MonkeyPatch,
) -> None:
    """Runs repeated real-process start -> ready -> stop -> reap cycles (default 6; configurable to 100 via
    `VEHICLE_SIL_DIRECT_XL_ITERATIONS=100`) and verifies zero FD, child-process, or asyncio-task leaks."""
    fake_bin = _require_fake_diagnostic_xl()
    raw_iters = os.environ.get("VEHICLE_SIL_DIRECT_XL_ITERATIONS", "6").strip()
    iterations = max(2, int(raw_iters))
    proc_fd_dir = Path("/proc/self/fd")

    def fd_count() -> int:
        return len(os.listdir(proc_fd_dir)) if proc_fd_dir.is_dir() else 0

    async def scenario() -> None:
        owner = DirectXlOwner(instance="G-real-loop")
        # Warm up loop/transports on iteration 0 before capturing baseline FD and task counts.
        warm = owner.start(ROW_DIAG, fake_bin, SEL_A1, use_stdin_eof_stop=False)
        assert await warm.wait_ready(timeout_s=scaled(10.0)) is True
        assert (await owner.stop(warm.target, timeout_s=scaled(10.0))).exit_code == 0
        await asyncio.sleep(0)

        base_fds = fd_count()
        base_tasks = len([t for t in asyncio.all_tasks() if not t.done()])

        for idx in range(iterations):
            use_eof = (idx % 2) == 1
            sel = SEL_A1 if (idx % 3) != 2 else SEL_P1
            d = owner.start(ROW_DIAG, fake_bin, sel, use_stdin_eof_stop=use_eof)
            assert await d.wait_ready(timeout_s=scaled(10.0)) is True
            res = await owner.stop(d.target, timeout_s=scaled(10.0))
            assert res.release == "released" and res.exit_code == 0
            assert owner.reserved_channels() == frozenset()

        await asyncio.sleep(0)
        end_fds = fd_count()
        end_tasks = len([t for t in asyncio.all_tasks() if not t.done()])
        if POSIX:
            assert children(os.getpid()) == []
        if proc_fd_dir.is_dir():
            assert end_fds <= base_fds + 2, f"FD leak across {iterations} cycles: {base_fds} -> {end_fds}"
        assert end_tasks == base_tasks, f"Task leak across {iterations} cycles: {base_tasks} -> {end_tasks}"

    asyncio.run(scenario())
