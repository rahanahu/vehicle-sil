# SPDX-License-Identifier: MIT
"""Internal implementation modules for scripts/benchmark-vtime.py.

Standard library only (Python 3.11+). Callers outside scripts/_benchmark_vtime/
should use the CLI entrypoint or symbols re-exported by scripts/benchmark-vtime.py.
"""

from __future__ import annotations

import functools
from collections.abc import Callable
from typing import Any


class ModuleContext:
    """Live attribute view over a module namespace (supports mock.patch.object and direct assignment)."""

    def __init__(self, namespace: dict[str, Any]) -> None:
        object.__setattr__(self, "_namespace", namespace)

    def __getattr__(self, name: str) -> Any:
        namespace: dict[str, Any] = object.__getattribute__(self, "_namespace")
        try:
            return namespace[name]
        except KeyError:
            raise AttributeError(name) from None


def bind_context(fn: Callable[..., Any], ctx: ModuleContext) -> Callable[..., Any]:
    """Bind a default runtime context to a benchmark helper while preserving its public signature."""

    @functools.wraps(fn)
    def wrapper(*args: Any, **kwargs: Any) -> Any:
        kwargs.setdefault("ctx", ctx)
        return fn(*args, **kwargs)

    return wrapper


_DEFAULT_RUNTIME: ModuleContext | None = None


def default_runtime() -> ModuleContext:
    """Return a fallback runtime backed by scripts/_benchmark_vtime/* defaults when called directly."""
    global _DEFAULT_RUNTIME
    if _DEFAULT_RUNTIME is not None:
        return _DEFAULT_RUNTIME

    import os
    import shutil
    import subprocess
    import sys
    from pathlib import Path

    import busy_machine
    import verify_common

    from . import cases, compile_flags, provenance, report, runner, verification

    ns: dict[str, Any] = {
        "Path": Path,
        "busy_machine": busy_machine,
        "os": os,
        "shutil": shutil,
        "subprocess": subprocess,
        "sys": sys,
        "verify_common": verify_common,
    }
    ctx = ModuleContext(ns)

    for mod in (cases, compile_flags, provenance, verification, runner, report):
        for name in getattr(mod, "__all__", ()):
            value = getattr(mod, name)
            if callable(value) and not isinstance(value, type):
                value = bind_context(value, ctx)
            ns[name] = value

    _DEFAULT_RUNTIME = ctx
    return ctx
