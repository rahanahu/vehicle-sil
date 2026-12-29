"""Single-server channel ownership and direct diagnostic supervision without hardware."""

from __future__ import annotations

import asyncio
from dataclasses import replace
import inspect
from types import SimpleNamespace

import pytest

from vehicle_sil_gui import direct_xl_process as delivery, process
from vehicle_sil_gui.direct_xl import DirectXlOwner, DirectXlRow, DirectXlSelection, DirectXlStopHandle
from vehicle_sil_gui.refusal import Refused
from vehicle_sil_gui.xl_channels import parse_xl_targets


A = DirectXlSelection("virtual:1", "virtual", 1, 100, 0, 0, 0, "list")
B = DirectXlSelection("virtual:2", "virtual", 2, 100, 0, 0, 1, "list")
P = DirectXlSelection("physical:1", "physical", 1, 200, 0, 12345, 0, "list")
ROW = DirectXlRow("Diag")
OTHER = DirectXlRow("Diag", origin="other")


class Child:
    def __init__(self):
        self.stdout = asyncio.StreamReader()
        self.stderr = asyncio.StreamReader()
        self.exit = asyncio.Event()
        self.stop = asyncio.Event()
        self.stdin = SimpleNamespace(close=self.stop.set)
        self.returncode = None

    async def wait(self):
        await self.exit.wait()
        return self.returncode

    def finish(self, code=0):
        self.returncode = code
        self.exit.set()
        self.stdout.feed_eof()
        self.stderr.feed_eof()


@pytest.fixture
def children(monkeypatch):
    # No OS calls for these in-memory children.
    async def kill_bounded(proc, timeout_s):
        return delivery.kill_tree(proc)

    monkeypatch.setattr(delivery, "kill_tree_bounded", kill_bounded)
    monkeypatch.setattr(delivery, "kill_tree", lambda proc: False)
    monkeypatch.setattr(delivery, "os_process_gone", lambda proc: proc.returncode is not None)
    return []


def make_owner(children, **kwargs):
    async def spawn(argv, cwd, stdin, no_window):
        assert stdin and no_window
        child = Child()
        children.append(child)
        child.stdout.feed_data(b"vector-xl-ready\r\n")
        return child

    return DirectXlOwner(instance="server", spawner=spawn, use_stdin_eof_stop=True, **kwargs)


def test_listing_pins_identity_and_rejects_inconsistent_or_ambiguous_channels():
    can = dict(target="virtual", number=1, hw_type=100, hw_index=0, serial=0, hw_channel=0)
    item = dict(value="virtual:1", usable=True, can=can)
    listing = dict(vehicle_sil_targets=1, tool="vehicle_sil_vector_xl_bridge", targets=[item])
    assert parse_xl_targets(listing, selection_basis="list") == (A,)
    for bad in (dict(number=True), dict(hw_type=False), dict(serial=-1), dict(hw_index=1 << 32),
                dict(hw_channel=0.0), dict(target="physical"), dict(number=2)):
        with pytest.raises(Refused):
            parse_xl_targets(dict(listing, targets=[dict(item, can=can | bad)]), selection_basis="list")
    for other in (dict(item, can=can | dict(serial=23)),
                  dict(item, value="virtual:2", can=can | dict(number=2))):
        with pytest.raises(Refused):
            parse_xl_targets(dict(listing, targets=[item, other]), selection_basis="list")
    pinned, = parse_xl_targets(listing, selection_basis="list")
    can["serial"] = 23
    assert pinned.channel_args() == ["--xl-target", "virtual", "--xl-channel", "1", "--expect-xl", "100,0,0,0"]
    assert parse_xl_targets(listing, selection_basis="next")[0].channel_key != pinned.channel_key


def test_all_channels_or_none_stale_completion_and_next_attempt(children):
    async def run():
        owner = make_owner(children)
        alias = replace(A, value="virtual:9", number=9)
        first = owner.reserve_bridge([A, P])
        for selected in (alias, P):
            with pytest.raises(Refused, match="reserved"):
                owner.start(ROW, "child", selected)
        assert not children
        assert not owner.settle_bridge(first)
        assert owner.reserved_channels() == {A.channel_key, P.channel_key}
        assert owner.settle_bridge(first, children_reaped=True)
        next_batch = owner.reserve_bridge([A, P])
        assert not owner.settle_bridge(first, children_reaped=True)
        with pytest.raises(Refused):
            owner.reserve_bridge([B, P])
        assert owner.reserved_channels() == next_batch.keys
        assert owner.settle_bridge(next_batch, unsent=True)
        with pytest.raises(Refused):
            owner.reserve_bridge([A, alias])
        assert not owner.reserved_channels()

        direct = owner.start(ROW, "child", A)
        for batch in ([P, alias], [A, P]):
            with pytest.raises(Refused):
                owner.reserve_bridge(batch)
        assert owner.reserved_channels() == {A.channel_key}
        assert await direct.wait_ready(2)
        assert len(children) == 1
        for timeout in (-1, float("nan"), float("inf"), 10**400):
            with pytest.raises(Refused):
                await owner.stop(direct.target, timeout_s=timeout)
        assert not children[0].stop.is_set()
        stop = owner.begin_stop(direct.target)
        assert children[0].stop.is_set()
        assert (await stop.wait(0)).release == "unknown"
        with pytest.raises(Refused):
            owner.reserve_bridge([P, A])
        children[0].finish()
        assert (await stop.wait(2)).release == "released"
        final = owner.reserve_bridge([P, A])
        assert not owner.request_stop(direct.target)
        assert owner.reserved_channels() == final.keys
        assert owner.settle_bridge(final, children_reaped=True)

    asyncio.run(run())


def test_monitor_registration_failure_rolls_back_only_unsent_start(children, monkeypatch):
    async def run():
        owner = make_owner(children)
        failed = []

        def reject(coro):
            failed.append(coro)
            with pytest.raises(Refused):
                owner.reserve_bridge([P, A])
            raise RuntimeError("cannot register monitor")

        with monkeypatch.context() as patch:
            patch.setattr(asyncio, "create_task", reject)
            with pytest.raises(RuntimeError, match="register monitor"):
                owner.start(ROW, "child", A)
        assert len(failed) == 1 and inspect.getcoroutinestate(failed[0]) == inspect.CORO_CLOSED
        assert not owner.targets() and not owner.reserved_channels() and not children
        accepted = owner.start(ROW, "child", A)
        assert await accepted.wait_ready(2)
        assert len(children) == 1
        children[0].finish()
        assert (await accepted.wait_closed(2)).released

    asyncio.run(run())


def test_clock_stop_inside_ready_never_publishes_running(children):
    async def run():
        fired = []
        snapshots = []

        def clock():
            task = asyncio.current_task()
            if not fired and task.get_coro().__qualname__.endswith("._read_stdout"):
                fired.append(owner.begin_stop(handle.target))
            return asyncio.get_running_loop().time()

        owner = make_owner(children, clock=clock, on_state_changed=lambda: snapshots.extend(owner.targets()))
        handle = owner.start(ROW, "child", A)
        assert not await handle.wait_ready(2)
        assert len(fired) == 1 and children[0].stop.is_set()
        children[0].finish()
        assert (await fired[0].wait(2)).release == "released"
        assert all(not s.ready and s.state != "running" for s in snapshots)
        retry = owner.start(ROW, "child", A)
        assert await retry.wait_ready(2)
        children[1].finish()
        assert (await retry.wait_closed(2)).released

    asyncio.run(run())


def test_cancel_batch_before_first_wait_restores_gate_but_keeps_live_child(children, monkeypatch):
    async def run():
        owner = make_owner(children)
        handle = owner.start(ROW, "child", A)
        assert await handle.wait_ready(2)
        gather = asyncio.gather
        injected = []

        def cancel_once(*coros, **kwargs):
            future = gather(*coros, **kwargs)
            if coros and all(c.cr_code is DirectXlStopHandle.wait.__code__ for c in coros):
                assert all(inspect.getcoroutinestate(c) == inspect.CORO_CREATED for c in coros)
                injected.append(future.cancel())
            return future

        with monkeypatch.context() as patch:
            patch.setattr(asyncio, "gather", cancel_once)
            with pytest.raises(asyncio.CancelledError):
                await owner.stop_all()
        assert injected == [True] and not owner.is_stop_all_active
        assert children[0].stop.is_set() and handle.snapshot().state == "stopping"
        with pytest.raises(Refused):
            owner.start(OTHER, "child", A)
        other = owner.start(OTHER, "child", B)
        assert await other.wait_ready(2)
        children[0].finish()
        assert (await handle.wait_closed(2)).released
        restarted = owner.start(ROW, "child", A)
        assert await restarted.wait_ready(2)
        assert restarted.snapshot().virtual_bus_crosstalk
        children[1].finish()
        children[2].finish()
        assert all(r.release == "released" for r in await owner.shutdown(timeout_s=2))
        assert not owner.reserved_channels()

    asyncio.run(run())


def test_failed_kill_retains_until_late_exit_without_retry(children, monkeypatch):
    async def run():
        owner = make_owner(children)
        handle = owner.start(ROW, "child", P)
        assert await handle.wait_ready(2)
        result = await owner.begin_stop(handle.target, hurry_grace_s=0).wait(2)
        assert result.request == "sent" and result.release == "remaining"
        assert len(children) == 1
        with pytest.raises(Refused):
            owner.reserve_bridge([A, P])
        children[0].stderr.feed_data(b"lost device\n")
        children[0].finish(1)
        end = await handle.wait_closed(2)
        assert end.released and end.fault_reason == "lost device"
        assert owner.reserve_bridge([A, P]).keys == {A.channel_key, P.channel_key}

    asyncio.run(run())


@pytest.mark.parametrize("failure", ["_read_stdout", "_read_stderr", "wait_exit"])
def test_reader_registration_failure_after_spawn_waits_for_late_exit(children, monkeypatch, failure):
    async def run():
        owner = make_owner(children)
        create = asyncio.create_task
        rejected = []

        def register(coro):
            if coro.cr_code.co_name == failure:
                rejected.append(coro)
                raise RuntimeError("registration failed")
            return create(coro)

        with monkeypatch.context() as patch:
            patch.setattr(asyncio, "create_task", register)
            handle = owner.start(ROW, "child", A)
            assert (await owner.observe(handle.target, timeout_s=2)).release == "remaining"
        assert len(rejected) == 1 and inspect.getcoroutinestate(rejected[0]) == inspect.CORO_CLOSED
        assert len(children) == 1 and children[0].stop.is_set()
        with pytest.raises(Refused):
            owner.reserve_bridge([A, P])
        children[0].finish()
        closed = await handle.wait_closed(2)
        assert closed.released and closed.terminal_reason == "reader-error"
        next_handle = owner.start(ROW, "child", A)
        assert await next_handle.wait_ready(2)
        children[1].finish()
        assert (await next_handle.wait_closed(2)).released

    asyncio.run(run())


def test_bridge_batch_checks_again_after_reentrant_selection(children):
    async def run():
        owner = make_owner(children)
        accepted = []

        def selections():
            yield A
            accepted.append(owner.start(ROW, "child", P))
            yield P

        with pytest.raises(Refused):
            owner.reserve_bridge(selections())
        assert owner.reserved_channels() == {P.channel_key}
        assert await accepted[0].wait_ready(2)
        assert len(children) == 1
        children[0].finish()
        assert (await accepted[0].wait_closed(2)).released
        assert owner.reserve_bridge([A, P]).keys == {A.channel_key, P.channel_key}

    asyncio.run(run())


def test_strict_ready_framing_is_opt_in():
    async def read(strict):
        stream = asyncio.StreamReader()
        stream.feed_data(b"ready\r\r\nready\r\nready\nready")
        stream.feed_eof()
        kwargs = {"strict_eol": True} if strict else {}
        return [line async for line in process.lines(stream, 20, **kwargs)]

    assert asyncio.run(read(False)) == ["ready"] * 4
    assert asyncio.run(read(True)) == ["ready\r", "ready", "ready"]


def test_no_window_is_opt_in_for_eof_children(monkeypatch):
    flags = []

    async def capture(*argv, **kwargs):
        flags.append(kwargs["creationflags"])

    monkeypatch.setattr(process, "WINDOWS", True)
    monkeypatch.setattr(process, "_USE_EXIT_PROTOCOL", False)
    monkeypatch.setattr(asyncio, "create_subprocess_exec", capture)
    asyncio.run(process.start(["child"], None))
    asyncio.run(process.start(["child"], None, no_window=True))
    assert flags == [0x200, 0x8000200]


def test_cancel_before_supervisor_runs_releases_only_the_unstarted_attempt(children):
    async def run():
        owner = make_owner(children)
        existing = asyncio.all_tasks()
        first = owner.start(ROW, "child", A)
        supervisor, = asyncio.all_tasks() - existing
        supervisor.cancel()
        end = await first.wait_closed(2)
        assert end.released and end.terminal_reason == "never-spawned"
        assert not children
        batch = owner.reserve_bridge([A])
        assert owner.settle_bridge(batch, unsent=True)
        next_handle = owner.start(ROW, "child", A)
        assert await next_handle.wait_ready(2)
        assert not owner.request_stop(first.target)
        children[0].finish()
        assert (await next_handle.wait_closed(2)).released

    asyncio.run(run())


@pytest.mark.parametrize("failure", ["_read_stdout", "_read_stderr", "wait_exit", "cancel_exit", None])
def test_manual_retry_after_failed_kill_with_or_without_exit_observer(children, monkeypatch, failure):
    async def run():
        owner = make_owner(children, kill_wait_s=0.01)
        kills = []

        def kill(proc):
            if proc.returncode is not None:
                return False
            kills.append(proc)
            if len(kills) == 1:
                return False
            proc.finish(-9)
            return True

        monkeypatch.setattr(delivery, "kill_tree", kill)
        loop = asyncio.get_running_loop()
        original = loop.get_task_factory()
        injected = []

        def factory(loop, coro, **kwargs):
            name = coro.cr_code.co_name
            if name == failure:
                injected.append(name)
                raise RuntimeError("child monitor unavailable")
            task = asyncio.Task(coro, loop=loop, **kwargs)
            if name == "wait_exit" and failure == "cancel_exit":
                injected.append(name)
                task.cancel()
            return task

        loop.set_task_factory(factory)
        try:
            handle = owner.start(ROW, "child", A)
            if failure is None:
                assert await handle.wait_ready(2)
                owner.begin_stop(handle.target, hurry_grace_s=0)
            assert (await owner.observe(handle.target, timeout_s=2)).release == "remaining"
        finally:
            loop.set_task_factory(original)
        assert len(injected) == int(failure is not None)
        assert len(kills) == 1 and handle.snapshot().allowed_stop
        with pytest.raises(Refused):
            owner.reserve_bridge([A, B])
        stop = await owner.begin_stop(handle.target, hurry_grace_s=0).wait(2)
        assert len(kills) == 2 and stop.release == "released"
        assert not owner.reserved_channels()
        retry = owner.start(ROW, "child", A)
        assert await retry.wait_ready(2)
        children[1].finish()
        assert (await retry.wait_closed(2)).released

    asyncio.run(run())


@pytest.mark.parametrize("operation", ["wait", "stop"])
def test_cancelled_before_spawn_does_not_settle_before_callback(children, operation):
    async def run():
        owner = make_owner(children)
        before = asyncio.all_tasks()
        handle = owner.start(ROW, "child", A)
        supervisor, = asyncio.all_tasks() - before
        supervisor.cancel()
        await asyncio.sleep(0)  # Task is done, its retirement callback is still queued.
        assert supervisor.done()
        if operation == "wait":
            assert (await handle.wait_closed(2)).released
        else:
            assert (await owner.stop(handle.target, timeout_s=2)).release == "released"
        assert not children and owner.reserve_bridge([A]).keys == {A.channel_key}

    asyncio.run(run())


@pytest.mark.parametrize("when", ["startup-timeout", "running", "during-reap", "late-exit"])
def test_interrupted_observer_preserves_reason_and_manual_retry(children, monkeypatch, when):
    async def run():
        now = [0.0]
        owner = make_owner(children, clock=lambda: now[0], kill_wait_s=0.01)
        kills = []

        def kill(proc):
            if proc.returncode is not None:
                return False
            kills.append(proc)
            if len(kills) == 1:
                return False
            proc.finish(-9)
            return True

        monkeypatch.setattr(delivery, "kill_tree", kill)
        before = asyncio.all_tasks()
        handle = owner.start(ROW, "child", A, start_timeout_s=1)
        supervisor, = asyncio.all_tasks() - before
        if when in ("running", "late-exit"):
            assert await handle.wait_ready(2)
            supervisor.cancel()
        else:
            if when == "startup-timeout":
                now[0] = 2.0
            await asyncio.sleep(0)  # Exit observer registered, before its first turn.
            exit_observer, = (t for t in asyncio.all_tasks() if t.get_coro().cr_code is process.wait_exit.__code__)
            exit_observer.cancel()
        await owner.observe(handle.target, timeout_s=2)
        if when == "during-reap":
            supervisor.cancel()
            await asyncio.sleep(0)
        assert len(kills) == 1 and handle.snapshot().allowed_stop
        with pytest.raises(Refused):
            owner.reserve_bridge([P, A])
        if when == "late-exit":
            # A non-cooperative child must not hold asyncio.run open forever.
            done, _ = await asyncio.wait([supervisor], timeout=2)
            assert supervisor in done
            assert owner.reserved_channels() == {A.channel_key}
            children[0].finish()
            assert owner.reserve_bridge([A]).keys == {A.channel_key}
            assert handle.snapshot().released
            return
        result = await owner.begin_stop(handle.target, hurry_grace_s=0).wait(2)
        assert result.release == "released" and len(kills) == 2
        if when == "startup-timeout":
            assert result.reason == "startup-timeout"
        assert owner.reserve_bridge([A]).keys == {A.channel_key}

    asyncio.run(run())


@pytest.mark.parametrize("action", ["direct", "bridge", "stop", "observe", "snapshot", "shutdown"])
def test_late_exit_after_cancel_reaps_once_before_reentrant_admission(children, action):
    async def run():
        completed = []
        restarted = []

        def terminal(snapshot):
            completed.append(snapshot.target)
            if len(completed) == 1 and action in ("direct", "bridge"):
                restarted.append(owner.start(OTHER, "child", A))

        owner = make_owner(children, kill_wait_s=0.01, on_terminal=terminal)
        before = asyncio.all_tasks()
        handle = owner.start(ROW, "child", A)
        supervisor, = asyncio.all_tasks() - before
        assert await handle.wait_ready(2)
        supervisor.cancel()
        done, _ = await asyncio.wait([supervisor], timeout=2)
        assert supervisor in done and not completed
        assert owner.reserved_channels() == {A.channel_key}
        children[0].finish()
        if action == "direct":
            with pytest.raises(Refused):
                owner.start(ROW, "child", A)
        elif action == "bridge":
            with pytest.raises(Refused):
                owner.reserve_bridge([P, A])
        elif action == "stop":
            assert (await owner.stop(handle.target, timeout_s=2)).release == "released"
        elif action == "observe":
            assert (await owner.observe(handle.target, timeout_s=2)).release == "released"
        elif action == "snapshot":
            assert not owner.targets()
        else:
            assert not await owner.shutdown(timeout_s=2)
        assert completed == [handle.target] and handle.snapshot().released
        if restarted:
            assert await restarted[0].wait_ready(2)
            assert not owner.request_stop(handle.target)
            assert owner.reserved_channels() == {A.channel_key}
            children[1].finish()
            assert (await restarted[0].wait_closed(2)).released
            assert completed == [handle.target, restarted[0].target]
        assert not owner.reserved_channels()

    asyncio.run(run())


@pytest.mark.parametrize("when", ["before", "after", "detached", "observed"])
def test_retry_is_owned_by_child_until_delivery_and_exit(children, monkeypatch, when):
    async def run():
        owner = make_owner(children, kill_wait_s=0.01)
        before = asyncio.all_tasks()
        handle = owner.start(ROW, "child", A)
        supervisor, = asyncio.all_tasks() - before
        assert await handle.wait_ready(2)
        assert (await owner.begin_stop(handle.target, hurry_grace_s=0).wait(2)).release == "remaining"
        calls = []
        entered, resume = asyncio.Event(), asyncio.Event()

        async def deliver(proc, timeout_s):
            calls.append(proc)
            entered.set()
            await resume.wait()
            proc.finish(1 if process.WINDOWS else -9)
            return True

        monkeypatch.setattr(delivery, "kill_tree_bounded", deliver)
        if when in ("before", "detached"):
            supervisor.cancel()
        if when == "detached":
            assert supervisor in (await asyncio.wait([supervisor], timeout=2))[0]
        stop = owner.begin_stop(handle.target)
        if when == "after":
            supervisor.cancel()
        duplicate = owner.begin_stop(handle.target)
        await asyncio.wait_for(entered.wait(), 1)
        assert not handle.snapshot().allowed_stop
        assert not handle.snapshot().released
        with pytest.raises(Refused):
            owner.reserve_bridge([P, A])
        with pytest.raises(TimeoutError):
            await handle.wait_closed(0)
        assert (await stop.wait(0)).release == "unknown"
        resume.set()
        for request in (stop, duplicate):
            result = await request.wait(2)
            assert result.release == "released" and result.force_kill_succeeded
        assert calls == children
        assert owner.reserve_bridge([A]).keys == {A.channel_key}

    asyncio.run(run())


@pytest.mark.parametrize("failure", ["register", "cancel", "error", "refused"])
def test_retry_delivery_failure_allows_next_explicit_stop(children, monkeypatch, failure):
    async def run():
        owner = make_owner(children)
        handle = owner.start(ROW, "child", A)
        assert await handle.wait_ready(2)
        assert (await owner.begin_stop(handle.target, hurry_grace_s=0).wait(2)).release == "remaining"
        create = asyncio.create_task
        calls = []

        def register(coro):
            if failure == "register":
                raise RuntimeError("no task")
            task = create(coro)
            if failure == "cancel":
                task.cancel()
            return task

        async def deliver(proc, timeout_s):
            calls.append(proc)
            if failure == "error":
                raise OSError("no delivery")
            return False

        with monkeypatch.context() as patch:
            patch.setattr(asyncio, "create_task", register)
            patch.setattr(delivery, "kill_tree_bounded", deliver)
            failed = owner.begin_stop(handle.target)
            result = await failed.wait(1)
        assert (result.request, result.release) == ("failed", "remaining")
        assert await owner.observe(handle.target, timeout_s=0) == result
        assert len(calls) == int(failure in ("error", "refused"))
        assert handle.snapshot().allowed_stop
        with pytest.raises(Refused):
            owner.reserve_bridge([A])

        def kill(proc):
            if proc.returncode is not None:
                return False
            proc.finish(1 if process.WINDOWS else -9)
            return True

        monkeypatch.setattr(delivery, "kill_tree", kill)
        assert (await owner.stop(handle.target, timeout_s=2)).release == "released"
        assert await failed.wait() == result
        assert owner.reserve_bridge([A]).keys == {A.channel_key}

    asyncio.run(run())


@pytest.mark.parametrize("request_status", ["sent", "failed"])
def test_observe_latest_failed_retry_after_prior_delivery(children, monkeypatch, request_status):
    async def run():
        now = 0.0
        ready, resume = asyncio.Event(), asyncio.Event()
        calls = []

        def changed():
            if (snap := owner.snapshot("D1")) and snap.allowed_stop and snap.stop_requested:
                ready.set()

        async def deliver(proc, timeout_s):
            nonlocal now
            calls.append(proc)
            if len(calls) == 1:
                now += timeout_s  # Exhaust the first exit wait without ending the child.
                return True
            if len(calls) == 3:
                await resume.wait()
            return False

        monkeypatch.setattr(delivery, "kill_tree_bounded", deliver)
        owner = make_owner(children, clock=lambda: now, on_state_changed=changed)
        child = owner.start(ROW, "child", A)
        assert await child.wait_ready(2)
        if request_status == "failed":
            children[0].stdin = None  # Preserve a failed cooperative request at exit.
        first = owner.begin_stop(child.target, hurry_grace_s=0)
        await asyncio.wait_for(ready.wait(), 2)
        assert (await first.wait(0)).force_kill_succeeded is True

        assert owner.request_stop(child.target)
        observed = await asyncio.wait_for(owner.observe(child.target), 2)
        assert (observed.request, observed.release, observed.reason, observed.force_kill_succeeded) == (
            "failed", "remaining", "force-kill-failed", True,
        )
        assert await owner.observe(child.target, timeout_s=0) == observed
        assert child.snapshot().allowed_stop and owner.reserved_channels() == {A.channel_key}

        retry = owner.begin_stop(child.target)
        assert (await owner.observe(child.target, timeout_s=0)).release == "unknown"
        resume.set()
        assert await asyncio.wait_for(owner.observe(child.target), 2) == await retry.wait(0) == observed
        assert calls == children * 3

        children[0].finish(1 if process.WINDOWS else -9)
        terminal = await owner.observe(child.target, timeout_s=2)
        assert terminal == await first.wait(0)
        assert terminal.request == request_status
        assert (terminal.release, terminal.reason, terminal.force_kill_succeeded) == ("released", "force-stopped", True)
        assert await retry.wait(0) == observed
        assert owner.reserve_bridge([A]).keys == {A.channel_key}

    asyncio.run(run())


def test_cancel_exit_wait_after_retry_delivery_keeps_success(children, monkeypatch):
    async def run():
        ready = asyncio.Event()
        calls = []

        def changed():
            if (snap := owner.snapshot("D1")) and snap.allowed_stop and snap.force_kill_succeeded:
                ready.set()

        owner = make_owner(children, on_state_changed=changed)
        child = owner.start(ROW, "child", A)
        assert await child.wait_ready(2)
        assert (await owner.begin_stop(child.target, hurry_grace_s=0).wait(2)).release == "remaining"

        async def cancel_wait(proc, seconds):
            calls.append(proc)
            raise asyncio.CancelledError

        with monkeypatch.context() as patch:
            patch.setattr(delivery, "kill_tree", lambda proc: True)
            patch.setattr(process, "wait_bounded", cancel_wait)
            retry = owner.begin_stop(child.target)
            await asyncio.wait_for(ready.wait(), 2)
        assert calls == children and owner.reserved_channels() == {A.channel_key}
        result = await retry.wait(0)
        assert (result.request, result.release, result.reason, result.force_kill_succeeded) == (
            "sent", "unknown", "release-timeout", True,
        )
        assert await owner.observe(child.target, timeout_s=0) == result
        children[0].finish(0)
        terminal = await retry.wait(2)
        assert (terminal.release, terminal.reason, terminal.force_kill_succeeded) == ("released", "stopped", False)
        assert owner.reserve_bridge([A]).keys == {A.channel_key}

    asyncio.run(run())


@pytest.mark.parametrize("mode", ["stop_all", "shutdown"])
def test_windows_retries_dispatch_together_after_supervisor_loss(children, monkeypatch, mode):
    async def run():
        monkeypatch.setattr(process, "WINDOWS", True)
        owner = make_owner(children, kill_wait_s=0.01)
        before = asyncio.all_tasks()
        handles = [owner.start(ROW, "child", A), owner.start(OTHER, "child", B)]
        supervisors = asyncio.all_tasks() - before
        for handle in handles:
            assert await handle.wait_ready(2)
        for task in supervisors:
            task.cancel()
        assert not (await asyncio.wait(supervisors, timeout=2))[1]
        synchronous, calls = [], []
        all_started = asyncio.Event()

        async def deliver(proc, timeout_s):
            calls.append(proc)
            if len(calls) == len(children):
                all_started.set()
            await all_started.wait()
            proc.finish(1)
            return True

        monkeypatch.setattr(delivery, "kill_tree", lambda proc: synchronous.append(proc))
        monkeypatch.setattr(delivery, "kill_tree_bounded", deliver)
        results = await getattr(owner, mode)(timeout_s=1)
        assert not synchronous and calls == children
        assert len(results) == 2 and all(r.release == "released" for r in results)
        assert not owner.reserved_channels()

    asyncio.run(run())


def test_retry_registration_reentry_and_late_exit_keep_single_ownership(children, monkeypatch):
    async def run():
        completed = []
        owner = make_owner(children, on_terminal=lambda snap: completed.append(snap.target))
        handle = owner.start(ROW, "child", A)
        assert await handle.wait_ready(2)
        assert (await owner.begin_stop(handle.target, hurry_grace_s=0).wait(2)).release == "remaining"
        create = asyncio.create_task
        duplicates, calls = [], []
        delivered = asyncio.Event()

        def register(coro):
            if not duplicates:
                duplicates.append(owner.begin_stop(handle.target))
            return create(coro)

        async def deliver(proc, timeout_s):
            calls.append(proc)
            delivered.set()
            return True

        monkeypatch.setattr(delivery, "kill_tree_bounded", deliver)
        with monkeypatch.context() as patch:
            patch.setattr(asyncio, "create_task", register)
            retry = owner.begin_stop(handle.target)
        assert (await retry.wait(0)).request == "unknown"
        await asyncio.wait_for(delivered.wait(), 1)
        assert calls == children and not completed
        assert (await retry.wait(0)).release == "unknown"
        with pytest.raises(Refused):
            owner.reserve_bridge([A])
        children[0].finish(-9)
        assert (await retry.wait(2)).release == "released"
        batch = owner.reserve_bridge([A])
        assert (await duplicates[0].wait(2)).release == "released"
        assert completed == [handle.target] and owner.reserved_channels() == batch.keys

    asyncio.run(run())


def test_displayed_batch_is_exact_and_starts_before_wait(children, monkeypatch):
    async def run():
        owner = make_owner(children)
        a = owner.start(ROW, "child", A)
        assert await a.wait_ready(2)
        b = owner.start(OTHER, "child", B)
        for stale in ((), (a.target,), (a.target, a.target), (a.target, "D99")):
            with pytest.raises(Refused) as exc:
                await owner.stop_all(expected_targets=stale)
            assert exc.value.status == 409
            assert not any(t.stop_requested for t in owner.targets())
        assert b.snapshot().state == "starting"
        gather = asyncio.gather
        def check_barrier(*coros, **kwargs):
            assert all(t.stop_requested for t in owner.targets())
            assert children[0].stop.is_set()
            return gather(*coros, **kwargs)

        async def competing_screen():
            with pytest.raises(Refused) as exc:
                await owner.stop_all(expected_targets=tuple(t.target for t in owner.targets()))
            assert exc.value.status == 409
            children[0].finish()

        task = asyncio.create_task(competing_screen())
        with monkeypatch.context() as patch:
            patch.setattr(asyncio, "gather", check_barrier)
            results = await owner.stop_all(expected_targets=(b.target, a.target), timeout_s=2)
        await task
        assert [r.release for r in results] == ["released", "released"]
        successor = owner.start(ROW, "child", A)
        with pytest.raises(Refused) as exc:
            await owner.stop_all(expected_targets=(a.target,))
        assert exc.value.status == 409 and not successor.snapshot().stop_requested
        await owner.shutdown(timeout_s=1)

    asyncio.run(run())
