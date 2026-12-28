"""Delivery status for direct diagnostic children. Only the child exit observer releases a channel."""

from __future__ import annotations

import asyncio
import contextlib
import os
import signal
import subprocess
import sys

from . import process


def has_exited(proc: asyncio.subprocess.Process) -> bool:
    """Whether process exit has been observed, independent of inherited output pipe EOF."""
    return proc.returncode is not None


def os_process_gone(proc: asyncio.subprocess.Process) -> bool:
    """Whether the OS process has already exited/vanished, even before asyncio updates `proc.returncode`."""
    if has_exited(proc):
        return True
    if process.WINDOWS:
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


def ask_to_stop(proc: asyncio.subprocess.Process) -> bool:
    """The polite signal to the whole group: SIGTERM, or CTRL_BREAK_EVENT on Windows.

    Returns True only when the signal was delivered.
    """
    if process.WINDOWS and os_process_gone(proc):
        return False
    try:
        if process.WINDOWS:
            os.kill(proc.pid, getattr(signal, "CTRL_BREAK_EVENT", 1))
        else:
            os.killpg(proc.pid, signal.SIGTERM)
        return True
    except OSError:
        return False


def kill_tree(proc: asyncio.subprocess.Process) -> bool:
    """Kills the child and what it started: SIGKILL to its process group, or taskkill /T /F on Windows.
    On POSIX it also works after the child has exited, as long as others of its group are left.

    Returns True only when force-termination was delivered to a not-yet-exited target, and False when
    the process had already exited/vanished or force-termination failed.
    """
    if process.WINDOWS:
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
                timeout=process.KILL_WAIT_S,
                check=False,
            )
            tk_ok = res.returncode == 0
        if not tk_ok and not os_process_gone(proc):
            try:
                proc.kill()
                proc_kill_ok = inner is None or getattr(inner, "returncode", None) is None
            except OSError:
                pass
        return tk_ok or proc_kill_ok
    pre_exited = has_exited(proc)
    try:
        os.killpg(proc.pid, signal.SIGKILL)
        return not pre_exited
    except OSError:
        return False


async def kill_tree_bounded(
    proc: asyncio.subprocess.Process,
    timeout_s: float = process.KILL_WAIT_S,
) -> bool:
    """Force-kills the child process tree asynchronously within `timeout_s`.
    On POSIX it also works after the child has exited, as long as others of its group are left.

    Returns True only when force-termination was delivered to a not-yet-exited target, and False when
    the process had already exited/vanished or force-termination timed out or failed.
    """
    if process.WINDOWS:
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
            except OSError:
                pass
        return tk_ok or proc_kill_ok
    return kill_tree(proc)
