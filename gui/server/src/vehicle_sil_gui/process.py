"""Child processes: started in a group of their own, read line by line, stopped with everything they started.

POSIX: the child leads a new session (process group); stopping it signals the whole group.
Windows: the child gets a new process group (CREATE_NEW_PROCESS_GROUP) so that CTRL_BREAK_EVENT reaches it
and not this server, and the last resort is `taskkill /T /F` (the tree). The Windows branch is written for
the ProactorEventLoop (asyncio's default there) but is not tested yet.
"""

from __future__ import annotations

import asyncio
import contextlib
import os
import signal
import subprocess
import sys
import weakref
from collections.abc import AsyncIterator, Callable, Coroutine, Sequence
from typing import Any, TypeVar

T = TypeVar("T")

WINDOWS = sys.platform == "win32"
READ_CHUNK = 64 * 1024
OUTPUT_GRACE_S = 2.0  # after a child has exited, how long the rest of its output is read
KILL_WAIT_S = 2.0  # after SIGKILL / taskkill, how long the exit is waited for
_USE_EXIT_PROTOCOL = sys.version_info < (3, 14)
_EXIT_EVENTS: weakref.WeakKeyDictionary[asyncio.subprocess.Process, asyncio.Event] = weakref.WeakKeyDictionary()


class _ExitAwareProtocol(asyncio.subprocess.SubprocessStreamProtocol):
    """Signals an Event on process exit, independent of EOF on inherited pipes (CPython < 3.14, gh-119710)."""

    def __init__(self, limit: int, loop: asyncio.AbstractEventLoop) -> None:
        super().__init__(limit=limit, loop=loop)
        self.exited = asyncio.Event()

    def process_exited(self) -> None:
        super().process_exited()
        self.exited.set()


def has_exited(proc: asyncio.subprocess.Process) -> bool:
    """Whether process exit has been observed, independent of inherited output pipe EOF."""
    return proc.returncode is not None


def os_process_gone(proc: asyncio.subprocess.Process) -> bool:
    """Whether the OS process has already exited/vanished, even before asyncio updates `proc.returncode`."""
    if has_exited(proc):
        return True
    if WINDOWS:
        inner = getattr(getattr(proc, "_transport", None), "_proc", None)
        if inner is None:
            return False
        if getattr(inner, "returncode", None) is not None:
            return True
        if sys.platform == "win32" or hasattr(inner, "_handle"):
            if callable(poll := getattr(inner, "poll", None)):
                with contextlib.suppress(OSError):
                    return poll() is not None
            return False
    try:
        os.kill(proc.pid, 0)
    except ProcessLookupError:
        return True
    except OSError:
        return False
    return False


async def start(
    argv: Sequence[str],
    cwd: str | os.PathLike | None,
    stdin: bool = True,
    *,
    no_window: bool = False,
) -> asyncio.subprocess.Process:
    kwargs: dict[str, Any] = {
        "cwd": cwd,
        "stdin": asyncio.subprocess.PIPE if stdin else asyncio.subprocess.DEVNULL,
        "stdout": asyncio.subprocess.PIPE,
        "stderr": asyncio.subprocess.PIPE,
    }
    if WINDOWS:
        # Default keeps console attachment so CTRL_BREAK_EVENT reaches console children;
        # dedicated stdin-pipe children opt into no_window=True to avoid console creation.
        flags = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
        if no_window:
            flags |= getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
        kwargs["creationflags"] = flags
    else:
        kwargs["start_new_session"] = True
    if not _USE_EXIT_PROTOCOL:
        return await asyncio.create_subprocess_exec(*argv, limit=READ_CHUNK, **kwargs)
    loop = asyncio.get_running_loop()
    transport, protocol = await loop.subprocess_exec(
        lambda: _ExitAwareProtocol(limit=READ_CHUNK, loop=loop),
        *argv,
        **kwargs,
    )
    proc = asyncio.subprocess.Process(transport, protocol, loop)
    _EXIT_EVENTS[proc] = protocol.exited
    return proc


async def run_to_end(argv: Sequence[str], cwd: str | os.PathLike | None, timeout_s: float,
                     max_output: int = 64 * 1024 * 1024,
                     track: set[asyncio.subprocess.Process] | None = None,
                     stdin: bytes | None = None) -> tuple[int, bytes, bytes]:
    """Runs a command; (exit code, stdout, stderr). Its standard input is empty, or `stdin` followed by its end
    (written while the output is read, so that a large input and a large output do not wait for each other; a
    child that does not read all of it is not waited for). On timeout the tree is killed and TimeoutError raised.
    Output beyond max_output bytes is dropped (the end of stderr is kept). The end is the process's exit, not the
    end of its output: what it started may keep the output open, so the rest is read for at most OUTPUT_GRACE_S.
    The process is in `track` while it runs."""
    proc = await start(argv, cwd, stdin=stdin is not None)
    if track is not None:
        track.add(proc)
    out, err = bytearray(), bytearray()

    async def feed(data: bytes) -> None:
        try:
            proc.stdin.write(data)
            await proc.stdin.drain()
        except (OSError, ValueError):  # the child ended or closed its input without reading all of it
            pass
        finally:
            try:
                proc.stdin.close()
            except (OSError, ValueError):
                pass

    async def collect(stream: asyncio.StreamReader, data: bytearray, keep_end: bool) -> None:
        try:
            while chunk := await stream.read(READ_CHUNK):
                data += chunk
                if len(data) > max_output:
                    if keep_end:
                        del data[:len(data) - max_output]
                    else:
                        del data[max_output:]
        except (OSError, ValueError):
            pass

    readers = asyncio.gather(collect(proc.stdout, out, False), collect(proc.stderr, err, True))
    feeder = asyncio.ensure_future(feed(stdin)) if stdin is not None else None
    try:
        try:
            async with asyncio.timeout(timeout_s):
                code = await wait_exit(proc)
        except TimeoutError:
            # The process may have exited in the same event-loop turn as the deadline.
            if proc.returncode is None:
                kill_tree(proc)
                await wait_bounded(proc, KILL_WAIT_S)
                raise
            code = proc.returncode
        kill_tree(proc)  # what it left in its group (POSIX)
        try:
            async with asyncio.timeout(OUTPUT_GRACE_S):
                await asyncio.shield(readers)
        except TimeoutError:
            pass
        return code, bytes(out), bytes(err)
    except BaseException:
        kill_tree(proc)
        if proc.returncode is None:
            try:
                await wait_bounded(proc, KILL_WAIT_S)
            except BaseException:
                pass
        raise
    finally:
        readers.cancel()
        if feeder is not None:
            feeder.cancel()
            await asyncio.gather(feeder, return_exceptions=True)
        await asyncio.gather(readers, return_exceptions=True)
        close_pipes(proc)
        if track is not None:
            track.discard(proc)


async def wait_exit(proc: asyncio.subprocess.Process) -> int:
    """Wait for process exit independently of EOF on its inherited output pipes.

    On Python 3.14+, Process.wait() resolves as soon as the process exits. On Python 3.11–3.13
    (CPython gh-119710, unfixed in 3.13.0–3.13.5), Process.wait() can remain pending until
    descendants close those pipes, so start() attaches an event signalled from
    SubprocessStreamProtocol.process_exited().
    """
    if proc.returncode is not None:
        return proc.returncode
    if _EXIT_EVENTS:
        try:
            exited = _EXIT_EVENTS.get(proc)
        except TypeError:
            exited = None
        if exited is not None:
            await exited.wait()
            if proc.returncode is not None:
                return proc.returncode
    return await proc.wait()


async def wait_bounded(proc: asyncio.subprocess.Process, seconds: float) -> bool:
    """Waits for the process to exit, at most `seconds`; whether it has."""
    try:
        async with asyncio.timeout(seconds):
            await wait_exit(proc)
        return True
    except TimeoutError:
        return proc.returncode is not None


async def run_thread_reclaimable(
    fn: Callable[..., T], cleanup: Callable[[T], object], *args: Any, **kwargs: Any,
) -> T:
    """Runs `fn` in a worker thread; if cancelled before returning, reclaims any produced value via `cleanup`."""
    fut = asyncio.ensure_future(asyncio.to_thread(fn, *args, **kwargs))
    try:
        return await asyncio.shield(fut)
    except asyncio.CancelledError:
        def _reclaim(done: asyncio.Future[T]) -> None:
            if not done.cancelled() and done.exception() is None:
                cleanup(done.result())

        _reclaim(fut) if fut.done() else fut.add_done_callback(_reclaim)
        raise


async def race_first(
    *coros: Coroutine[Any, Any, Any], timeout: float | None = None, propagate: bool = True,
) -> tuple[int, Any] | None:
    """Runs coroutines until one finishes (or `timeout` expires), cancels and awaits the rest, and returns
    `(index, result)` or `None` on timeout. When `propagate` is True, raises a single winner exception."""
    if not coros:
        return None
    tasks = [asyncio.create_task(coro) for coro in coros]
    try:
        done, _ = await asyncio.wait(tasks, timeout=timeout, return_when=asyncio.FIRST_COMPLETED)
        winner = next((i for i, task in enumerate(tasks) if task in done), None)
        if winner is None:
            return None
        task = tasks[winner]
        if task.cancelled():
            return (winner, None)
        exc = task.exception()
        if exc is not None:
            if propagate or not isinstance(exc, Exception):
                raise exc
            return (winner, None)
        return (winner, task.result())
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


async def wait_exit_or_hurry(proc: asyncio.subprocess.Process, hurry: asyncio.Event,
                             seconds: float | None) -> bool:
    """Waits for the process to exit, at most `seconds`, returning early if `hurry` is set;
    whether it has exited."""
    if proc.returncode is not None:
        return True
    winner = await race_first(wait_exit(proc), hurry.wait(), timeout=seconds)
    return (winner is not None and winner[0] == 0) or proc.returncode is not None


def close_pipes(proc: asyncio.subprocess.Process) -> None:
    """Closes this side of the child's pipes (a descendant may still hold the other side open)."""
    transport = getattr(proc, "_transport", None)
    if transport is not None and has_exited(proc):
        transport.close()


async def lines(
    stream: asyncio.StreamReader,
    max_line: int,
    *,
    strict_eol: bool = False,
) -> AsyncIterator[str | None]:
    """The lines of a stream, decoded as UTF-8 (a bad byte becomes U+FFFD), without the line end.
    A line longer than max_line bytes is skipped, and None stands in its place.
    When strict_eol is True, only LF/CRLF-terminated lines are yielded (at most one trailing CR is
    removed before LF, and unterminated trailing bytes at EOF are discarded)."""
    buffer = bytearray()
    skipping = False
    while True:
        chunk = await stream.read(READ_CHUNK)
        if not chunk:
            break
        buffer += chunk
        while True:
            end = buffer.find(b"\n")
            if end < 0:
                if len(buffer) > max_line:
                    if not skipping:
                        yield None
                    skipping = True
                    buffer.clear()
                break
            line = bytes(buffer[:end])
            del buffer[:end + 1]
            if skipping or len(line) > max_line:
                if not skipping:
                    yield None
                skipping = False
                continue
            raw = line.removesuffix(b"\r") if strict_eol else line.rstrip(b"\r")
            yield raw.decode("utf-8", "replace")
    if not strict_eol and buffer and not skipping:
        yield bytes(buffer).rstrip(b"\r").decode("utf-8", "replace")


def ask_to_stop(proc: asyncio.subprocess.Process) -> bool:
    """The polite signal to the whole group: SIGTERM, or CTRL_BREAK_EVENT on Windows.

    Returns True when signal delivery succeeded or the process had already exited, and False when
    signal delivery was refused while the process remained alive.
    """
    if WINDOWS and os_process_gone(proc):
        return True
    try:
        if WINDOWS:
            os.kill(proc.pid, getattr(signal, "CTRL_BREAK_EVENT", 1))
        else:
            os.killpg(proc.pid, signal.SIGTERM)
        return True
    except ProcessLookupError:
        return True
    except (PermissionError, OSError):
        return os_process_gone(proc) if WINDOWS else has_exited(proc)


def kill_tree(proc: asyncio.subprocess.Process) -> bool:
    """Kills the child and what it started: SIGKILL to its process group, or taskkill /T /F on Windows.
    On POSIX it also works after the child has exited, as long as others of its group are left.

    Returns True only when force-termination was delivered to a not-yet-exited target, and False when
    the process had already exited/vanished or force-termination failed.
    """
    if WINDOWS:
        if os_process_gone(proc):
            return False
        inner = getattr(getattr(proc, "_transport", None), "_proc", None)
        tk_ok = False
        proc_kill_ok = False
        with contextlib.suppress(subprocess.TimeoutExpired, OSError):
            res = subprocess.run(
                ["taskkill", "/T", "/F", "/PID", str(proc.pid)],
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=KILL_WAIT_S,
                check=False,
            )
            tk_ok = res.returncode == 0
        if not tk_ok and not os_process_gone(proc):
            try:
                proc.kill()
                proc_kill_ok = inner is None or getattr(inner, "returncode", None) is None
            except (ProcessLookupError, PermissionError, OSError):
                pass
        return tk_ok or proc_kill_ok
    pre_exited = has_exited(proc)
    try:
        os.killpg(proc.pid, signal.SIGKILL)
        return not pre_exited
    except (ProcessLookupError, PermissionError, OSError):
        return False


async def kill_tree_bounded(
    proc: asyncio.subprocess.Process,
    timeout_s: float = KILL_WAIT_S,
) -> bool:
    """Force-kills the child process tree asynchronously within `timeout_s`.
    On POSIX it also works after the child has exited, as long as others of its group are left.

    Returns True only when force-termination was delivered to a not-yet-exited target, and False when
    the process had already exited/vanished or force-termination timed out or failed.
    """
    if WINDOWS:
        if os_process_gone(proc):
            return False
        inner = getattr(getattr(proc, "_transport", None), "_proc", None)
        tk_ok = False
        proc_kill_ok = False
        tk_proc: asyncio.subprocess.Process | None = None
        try:
            tk_proc = await asyncio.create_subprocess_exec(
                "taskkill", "/T", "/F", "/PID", str(proc.pid),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000),
            )
            async with asyncio.timeout(timeout_s):
                rc = await tk_proc.wait()
            tk_ok = rc == 0
        except (TimeoutError, OSError):
            tk_ok = False
            if tk_proc is not None and tk_proc.returncode is None:
                with contextlib.suppress(ProcessLookupError, PermissionError, OSError):
                    tk_proc.kill()
                with contextlib.suppress(TimeoutError, OSError):
                    async with asyncio.timeout(min(0.1, max(timeout_s, 0.01))):
                        await tk_proc.wait()
        finally:
            if tk_proc is not None:
                if tk_proc.returncode is None:
                    with contextlib.suppress(ProcessLookupError, PermissionError, OSError):
                        tk_proc.kill()
                tk_transport = getattr(tk_proc, "_transport", None)
                if tk_transport is not None:
                    tk_transport.close()
        if not tk_ok and not os_process_gone(proc):
            try:
                proc.kill()
                proc_kill_ok = inner is None or getattr(inner, "returncode", None) is None
            except (ProcessLookupError, PermissionError, OSError):
                pass
        return tk_ok or proc_kill_ok
    pre_exited = has_exited(proc)
    try:
        os.killpg(proc.pid, signal.SIGKILL)
        return not pre_exited
    except (ProcessLookupError, PermissionError, OSError):
        return False
