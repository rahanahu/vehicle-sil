# SPDX-License-Identifier: MIT
"""Internal implementation modules for scripts/package.py.

Standard library only (Python 3.11+). Callers outside scripts/_package/ should
use the CLI entrypoint or public symbols re-exported by scripts/package.py.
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
    """Bind a default runtime context to a package helper while preserving its public signature."""

    @functools.wraps(fn)
    def wrapper(*args: Any, **kwargs: Any) -> Any:
        kwargs.setdefault("ctx", ctx)
        return fn(*args, **kwargs)

    return wrapper


_DEFAULT_RUNTIME: ModuleContext | None = None


def default_runtime() -> ModuleContext:
    """Return a fallback runtime backed by scripts/_package/* defaults when called directly."""
    global _DEFAULT_RUNTIME
    if _DEFAULT_RUNTIME is not None:
        return _DEFAULT_RUNTIME

    import shutil
    import subprocess

    from . import common, deps, templates, tools, verify, version

    ns: dict[str, Any] = {
        "shutil": shutil,
        "subprocess": subprocess,
    }
    ctx = ModuleContext(ns)

    for mod in (common, templates, deps, version, verify, tools):
        for name in getattr(mod, "__all__", ()):
            value = getattr(mod, name)
            if name == "Step" and isinstance(value, type):
                value = type("Step", (value,), {"_ctx": ctx})
            elif callable(value) and not isinstance(value, type):
                value = bind_context(value, ctx)
            ns[name] = value

    _DEFAULT_RUNTIME = ctx
    return ctx
