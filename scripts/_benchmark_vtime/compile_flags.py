# SPDX-License-Identifier: MIT
"""Compile-command tokenization, response-file expansion, wrapper stripping, and compiler flag parsing."""

from __future__ import annotations

import re
import shlex
import subprocess
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any

from . import ModuleContext, default_runtime

_COMPILER_BASENAME_RE = re.compile(
    r"^(?:[a-z0-9][a-z0-9_+.-]*-)?"
    r"(?:(?:g\+\+|gcc|clang\+\+|clang-cl|clang)(?:-mp-\d+(?:\.\d+)*|-?\d+(?:\.\d+)*)?(?:-(?:posix|win32))?|"
    r"(?:c\+\+|cc|cl|icpx|icx-cl|icx-cc|icx|icpc|icc|nvc\+\+|nvc|nvcc|armclang\+\+|armclang|"
    r"em\+\+|emcc|q\+\+|qcc|mpicxx|mpic\+\+|mpicc)(?:-\d+(?:\.\d+)*)?)$"
)
_CCACHE_VALUE_FLAGS = frozenset({"-o", "--set-config", "--config-path"})


def _empty_target_flags(*, ctx: ModuleContext | None = None) -> dict[str, Any]:
    _ = ctx
    return {
        "compiler_id": None,
        "compiler_version": None,
        "compiler_banner": None,
        "optimization_flags": None,
        "effective_opt_level": None,
        "codegen_and_defines": None,
        "sanitizers": None,
        "ndebug": None,
    }


def _strip_matching_quotes(tok: str, *, ctx: ModuleContext | None = None) -> str:
    _ = ctx
    if len(tok) >= 2 and tok[0] == tok[-1] and tok[0] in ('"', "'"):
        return tok[1:-1]
    return tok


def _split_windows_cmd_tokens(
    cmd: str,
    *,
    reject_shell_ops: bool = False,
    ctx: ModuleContext | None = None,
) -> list[str]:
    """Split a Windows command line / response file honoring mid-token quotes and \\\" escapes."""
    _ = ctx
    tokens: list[str] = []
    buf: list[str] = []
    in_quote = False
    has_token = False
    i = 0
    n = len(cmd)
    while i < n:
        ch = cmd[i]
        if reject_shell_ops and (ch in ("\n", "\r") or (not in_quote and ch in ("&", "|"))):
            raise ValueError("unsupported shell operator in command")
        if ch.isspace() and not in_quote:
            if has_token:
                tokens.append("".join(buf))
                buf.clear()
                has_token = False
            i += 1
            continue
        has_token = True
        if ch == "\\":
            bs_start = i
            while i < n and cmd[i] == "\\":
                i += 1
            bs_count = i - bs_start
            if i < n and cmd[i] == '"':
                buf.append("\\" * (bs_count // 2))
                if bs_count % 2 == 1:
                    buf.append('"')
                else:
                    in_quote = not in_quote
                i += 1
            else:
                buf.append("\\" * bs_count)
            continue
        if ch == '"':
            in_quote = not in_quote
            i += 1
            continue
        buf.append(ch)
        i += 1
    if in_quote:
        raise ValueError("No closing quotation")
    if has_token:
        tokens.append("".join(buf))
    return tokens


def _split_cmd_tokens(cmd: str, windows: bool, *, ctx: ModuleContext | None = None) -> list[str]:
    rt = ctx or default_runtime()
    if windows:
        return rt._split_windows_cmd_tokens(cmd)
    return shlex.split(cmd, posix=True)


def _validate_posix_shell_command(cmd: str, *, ctx: ModuleContext | None = None) -> None:
    """Reject unquoted shell operators/newlines and unescaped POSIX expansions before quote stripping."""
    _ = ctx
    in_single = False
    in_double = False
    i = 0
    n = len(cmd)
    while i < n:
        ch = cmd[i]
        if in_single:
            if ch == "'":
                in_single = False
            i += 1
            continue
        if in_double:
            if ch == "\\" and i + 1 < n:
                nxt = cmd[i + 1]
                if nxt in ("\n", "\r"):
                    raise ValueError("unsupported shell line continuation in command")
                if nxt in ('"', "\\", "$", "`"):
                    i += 2
                    continue
            if ch == '"':
                in_double = False
                i += 1
                continue
            if ch in ("$", "`"):
                raise ValueError(f"unsupported shell expansion in command: {ch!r}")
            i += 1
            continue
        if ch == "\\":
            if i + 1 >= n:
                raise ValueError("No escaped character")
            if cmd[i + 1] in ("\n", "\r"):
                raise ValueError("unsupported shell line continuation in command")
            i += 2
            continue
        if ch == "'":
            in_single = True
            i += 1
            continue
        if ch == '"':
            in_double = True
            i += 1
            continue
        if ch == "#" and (i == 0 or cmd[i - 1].isspace()):
            raise ValueError("unsupported shell comment in command")
        if ch in (";", "&", "|", "\n", "\r", "$", "`"):
            raise ValueError(f"unsupported shell syntax in command: {ch!r}")
        i += 1
    if in_single or in_double:
        raise ValueError("No closing quotation")


def _split_cc_command(cmd: str, windows: bool, *, ctx: ModuleContext | None = None) -> list[str]:
    """Split a compile_commands.json command string, failing closed on shell operators/expansions."""
    rt = ctx or default_runtime()
    if windows:
        return rt._split_windows_cmd_tokens(cmd, reject_shell_ops=True)
    rt._validate_posix_shell_command(cmd)
    return shlex.split(cmd, posix=True)


def _is_existing_dir(path: Path | None, *, ctx: ModuleContext | None = None) -> bool:
    _ = ctx
    if path is None:
        return False
    try:
        return path.is_dir()
    except OSError:
        return False


def _resolve_path_in_dir(
    base_dir: Path | None,
    path_str: str,
    *,
    windows: bool,
    ctx: ModuleContext | None = None,
) -> Path | None:
    rt = ctx or default_runtime()
    if not path_str or "\x00" in path_str:
        return None
    if windows:
        win_p = PureWindowsPath(path_str)
        if win_p.is_absolute():
            return rt.Path(path_str)
        if win_p.drive:
            return None
        if path_str.startswith("\\"):
            if rt.os.name == "nt" and rt._is_existing_dir(base_dir):
                assert base_dir is not None
                return base_dir / path_str
            return None
        if path_str.startswith("/"):
            if rt.os.name == "nt":
                if rt._is_existing_dir(base_dir):
                    assert base_dir is not None
                    return base_dir / path_str
                return None
            return rt.Path(path_str)
        if not rt._is_existing_dir(base_dir):
            return None
        assert base_dir is not None
        rel = path_str.replace("\\", "/") if rt.os.name != "nt" else path_str
        return base_dir / rel
    p = rt.Path(path_str)
    if PurePosixPath(path_str).is_absolute() or p.is_absolute():
        return p
    if not rt._is_existing_dir(base_dir):
        return None
    assert base_dir is not None
    return base_dir / p


def _validate_entry_dir(
    raw_dir: Any,
    *,
    windows: bool,
    ctx: ModuleContext | None = None,
) -> Path | None:
    rt = ctx or default_runtime()
    if not isinstance(raw_dir, str):
        return None
    if not raw_dir.strip() or "\x00" in raw_dir:
        return None
    if windows:
        if PureWindowsPath(raw_dir).is_absolute():
            return rt.Path(raw_dir)
        if rt.os.name != "nt" and rt.Path(raw_dir).is_absolute():
            return rt.Path(raw_dir)
        return None
    p = rt.Path(raw_dir)
    if not (PurePosixPath(raw_dir).is_absolute() or p.is_absolute()):
        return None
    return p


def _read_response_file_text(rsp_path: Path, *, ctx: ModuleContext | None = None) -> str:
    _ = ctx
    raw = rsp_path.read_bytes()
    if raw.startswith((b"\xff\xfe", b"\xfe\xff")):
        text = raw.decode("utf-16")
    else:
        text = raw.decode("utf-8-sig")
    if "\x00" in text:
        raise ValueError("NUL byte in response file")
    return text


def _uses_windows_rsp_quoting(
    compiler_path: str | None,
    compiler_id: str | None,
    windows: bool,
    *,
    ctx: ModuleContext | None = None,
) -> bool:
    rt = ctx or default_runtime()
    if not windows:
        return False
    if compiler_path:
        base = rt._strip_matching_quotes(compiler_path).replace("\\", "/").rsplit("/", 1)[-1].lower()
        if base.endswith(".exe"):
            base = base[:-4]
        if base in ("cl", "clang-cl") or base.endswith(("-cl", "_cl")):
            return True
        return False
    if compiler_id:
        return compiler_id.strip().upper() == "MSVC"
    return True


def _is_literal_at_argument(
    tok: str,
    prev_tok: str | None,
    rsp_path: Path | None,
    base_dir: Path | None,
    *,
    windows: bool = False,
    ctx: ModuleContext | None = None,
) -> bool:
    rt = ctx or default_runtime()
    if prev_tok == "-Xlinker" and tok.startswith(("@loader_path", "@executable_path", "@rpath")):
        return True
    lit_str = rt._strip_matching_quotes(tok)
    lit_path = rt._resolve_path_in_dir(base_dir, lit_str, windows=windows)
    if lit_path is None:
        return False
    try:
        return lit_path.exists() and (rsp_path is None or not rsp_path.exists())
    except OSError:
        return False


def _expand_response_files(
    tokens: list[str],
    base_dir: Path | None,
    windows: bool,
    depth: int = 0,
    *,
    rsp_windows: bool | None = None,
    ctx: ModuleContext | None = None,
) -> tuple[list[str], list[str]]:
    rt = ctx or default_runtime()
    use_win_rsp = windows if rsp_windows is None else rsp_windows
    if depth >= 4:
        unreadable = [tok for tok in tokens if tok.startswith("@") and len(tok) > 1]
        return list(tokens), unreadable
    out: list[str] = []
    unreadable: list[str] = []
    prev_tok: str | None = None
    for tok in tokens:
        if tok.startswith("@") and len(tok) > 1:
            rsp_str = rt._strip_matching_quotes(tok[1:])
            rsp_path = rt._resolve_path_in_dir(base_dir, rsp_str, windows=windows)
            if rsp_path is not None:
                try:
                    if rsp_path.is_file():
                        rsp_text = rt._read_response_file_text(rsp_path)
                        rsp_tokens = rt._split_cmd_tokens(rsp_text, use_win_rsp)
                        nested_out, nested_unreadable = rt._expand_response_files(
                            rsp_tokens, base_dir, windows, depth + 1, rsp_windows=use_win_rsp
                        )
                        out.extend(nested_out)
                        unreadable.extend(nested_unreadable)
                        prev_tok = nested_out[-1] if nested_out else None
                        continue
                except (OSError, ValueError):
                    unreadable.append(tok)
                    out.append(tok)
                    prev_tok = tok
                    continue
            if rt._is_literal_at_argument(tok, prev_tok, rsp_path, base_dir, windows=windows):
                out.append(tok)
                prev_tok = tok
                continue
            unreadable.append(tok)
        out.append(tok)
        prev_tok = tok
    return out, unreadable


def parse_flag_tokens(tokens: list[str], *, ctx: ModuleContext | None = None) -> dict[str, Any]:
    """Extract optimization, codegen/define, sanitizer, and NDEBUG facts from compiler tokens."""
    _ = ctx
    opt_flags: list[str] = []
    codegen: list[str] = []
    active_sanitizers: list[tuple[str, str]] = []
    ndebug = False

    for tok in tokens:
        if re.fullmatch(r"(?:-O[0-3sSzZg]?|-Ofast|/O[12dsx])", tok):
            opt_flags.append(tok)
        elif tok in ("-DNDEBUG", "/DNDEBUG") or tok.startswith(("-DNDEBUG=", "/DNDEBUG=")):
            ndebug = True
            codegen.append(tok)
        elif tok in ("-UNDEBUG", "/UNDEBUG"):
            ndebug = False
            codegen.append(tok)
        elif tok == "-DDEBUG" or tok.startswith(("-flto", "-march=", "-mtune=", "-mcpu=", "-ffast-math")):
            codegen.append(tok)
        elif re.fullmatch(r"-g(?:[0-3]|gdb|dwarf(?:-[2-5])?)?", tok):
            codegen.append(tok)
        elif tok.startswith("-fsanitize=") or tok.startswith("/fsanitize="):
            prefix = tok[: len("-fsanitize=")]
            for item in tok.split("=", 1)[1].split(","):
                name = item.strip()
                if name and (prefix, name) not in active_sanitizers:
                    active_sanitizers.append((prefix, name))
        elif tok.startswith("-fno-sanitize="):
            disabled = {item.strip() for item in tok.split("=", 1)[1].split(",") if item.strip()}
            if "all" in disabled:
                active_sanitizers.clear()
            else:
                active_sanitizers = [(p, n) for p, n in active_sanitizers if n not in disabled]

    return {
        "optimization_flags": opt_flags,
        "effective_opt_level": opt_flags[-1] if opt_flags else None,
        "codegen_and_defines": codegen,
        "sanitizers": [f"{p}{n}" for p, n in active_sanitizers],
        "ndebug": ndebug,
    }


def _is_plausible_compiler_token(
    tok: str,
    *,
    windows: bool,
    ctx: ModuleContext | None = None,
) -> bool:
    _ = ctx
    if not tok or tok != tok.strip() or "\x00" in tok:
        return False
    if tok[0] in ('"', "'") or tok[-1] in ('"', "'"):
        return False
    if tok.startswith("-"):
        return False
    if windows and tok.startswith("/"):
        return False
    if "=" in tok and "/" not in tok and "\\" not in tok:
        return False
    norm = tok.replace("\\", "/")
    if tok.startswith("@") and "/" not in norm:
        return False
    base = norm.rsplit("/", 1)[-1].lower()
    for ext in (".exe", ".bat", ".cmd"):
        if base.endswith(ext):
            base = base[: -len(ext)]
            break
    if base.endswith(".real"):
        base = base[: -len(".real")]
    return bool(_COMPILER_BASENAME_RE.fullmatch(base))


def _resolve_compiler_path(
    compiler_path: str,
    effective_dir: Path | None,
    *,
    windows: bool,
    ctx: ModuleContext | None = None,
) -> str | None:
    rt = ctx or default_runtime()
    if not compiler_path or "\x00" in compiler_path:
        return None
    has_sep = "/" in compiler_path or (windows and "\\" in compiler_path)
    has_win_drive = windows and bool(PureWindowsPath(compiler_path).drive)
    if not has_sep and not has_win_drive:
        return compiler_path
    if windows:
        if PureWindowsPath(compiler_path).is_absolute():
            return compiler_path
    elif PurePosixPath(compiler_path).is_absolute() or rt.Path(compiler_path).is_absolute():
        return compiler_path
    resolved = rt._resolve_path_in_dir(effective_dir, compiler_path, windows=windows)
    if resolved is None:
        return None
    return str(resolved)


def _compiler_identity_key(
    compiler_path: str,
    *,
    windows: bool,
    ctx: ModuleContext | None = None,
) -> PurePosixPath | PureWindowsPath:
    _ = ctx
    if windows:
        return PureWindowsPath(compiler_path)
    return PurePosixPath(compiler_path)


def _parse_env_args(tokens: list[str], i: int, *, ctx: ModuleContext | None = None) -> tuple[int, str | None] | None:
    """Parse simple unambiguous env options and assignments; fail closed on anything else."""
    _ = ctx
    chdir_target: str | None = None
    while i < len(tokens):
        tok = tokens[i]
        if tok in ("--", "-"):
            i += 1
            break
        if not tok.startswith("-"):
            break
        if tok in ("-i", "--ignore-environment"):
            i += 1
            continue
        if tok in ("-u", "--unset"):
            if i + 1 >= len(tokens) or not tokens[i + 1]:
                return None
            i += 2
            continue
        if tok.startswith("--unset="):
            if len(tok) == len("--unset="):
                return None
            i += 1
            continue
        if tok in ("-C", "--chdir"):
            if i + 1 >= len(tokens) or not tokens[i + 1]:
                return None
            chdir_target = tokens[i + 1]
            i += 2
            continue
        if tok.startswith("--chdir="):
            val = tok[len("--chdir=") :]
            if not val:
                return None
            chdir_target = val
            i += 1
            continue
        return None
    while i < len(tokens):
        tok = tokens[i]
        if "=" in tok and not tok.startswith(("-", "=")):
            i += 1
            continue
        break
    return i, chdir_target


def _parse_cmake_env_args(tokens: list[str], i: int, *, ctx: ModuleContext | None = None) -> int | None:
    """Parse `cmake -E env` options and assignments; return next_index or None."""
    _ = ctx
    while i < len(tokens):
        tok = tokens[i]
        if tok == "--":
            return i + 1
        if tok.startswith("--unset="):
            if len(tok) == len("--unset="):
                return None
            i += 1
            continue
        if tok == "--modify":
            if i + 1 >= len(tokens) or not tokens[i + 1]:
                return None
            i += 2
            continue
        if "=" in tok and not tok.startswith(("-", "=")):
            i += 1
            continue
        if tok.startswith("-"):
            return None
        break
    return i


def _resolve_compiler_invocation(
    tokens: list[str],
    base_dir: Path | None,
    *,
    windows: bool,
    ctx: ModuleContext | None = None,
) -> tuple[str | None, int, Path | None]:
    """Peel known compiler wrappers, track effective working directory, and validate compiler token."""
    rt = ctx or default_runtime()
    if not tokens or any("\x00" in tok for tok in tokens):
        return None, len(tokens), None
    effective_dir = base_dir
    i = 0
    while i < len(tokens):
        tok = tokens[i]
        base = tok.replace("\\", "/").rsplit("/", 1)[-1].lower()
        if base.endswith(".exe"):
            base = base[:-4]
        if base == "cmake":
            if i + 2 < len(tokens) and tokens[i + 1] == "-E":
                subcmd = tokens[i + 2].lower()
                if subcmd == "env":
                    next_i = rt._parse_cmake_env_args(tokens, i + 3)
                    if next_i is None:
                        return None, len(tokens), None
                    i = next_i
                    continue
                if subcmd == "chdir":
                    if i + 4 >= len(tokens):
                        return None, len(tokens), None
                    new_dir = rt._resolve_path_in_dir(effective_dir, tokens[i + 3], windows=windows)
                    if new_dir is None:
                        return None, len(tokens), None
                    effective_dir = new_dir
                    i += 4
                    continue
            return None, len(tokens), None
        if base == "env":
            parsed_env = rt._parse_env_args(tokens, i + 1)
            if parsed_env is None:
                return None, len(tokens), None
            next_i, chdir_target = parsed_env
            if chdir_target is not None:
                new_dir = rt._resolve_path_in_dir(effective_dir, chdir_target, windows=windows)
                if new_dir is None:
                    return None, len(tokens), None
                effective_dir = new_dir
            i = next_i
            continue
        if base in rt.COMPILER_WRAPPERS:
            i += 1
            if base == "ccache":
                while i < len(tokens):
                    cur = tokens[i]
                    if "=" in cur and not cur.startswith(("-", "=")):
                        i += 1
                    elif cur in _CCACHE_VALUE_FLAGS:
                        if i + 1 >= len(tokens) or not tokens[i + 1]:
                            return None, len(tokens), None
                        i += 2
                    elif cur.startswith("--set-config=") and "=" in cur[len("--set-config=") :]:
                        i += 1
                    elif cur.startswith("--config-path=") and len(cur) > len("--config-path="):
                        i += 1
                    elif cur.startswith("-o") and "=" in cur[2:]:
                        i += 1
                    elif cur == "--":
                        i += 1
                        break
                    elif cur.startswith("-"):
                        return None, len(tokens), None
                    else:
                        break
            else:
                if i < len(tokens) and tokens[i] == "--":
                    i += 1
                elif i < len(tokens) and tokens[i].startswith("-"):
                    return None, len(tokens), None
            continue
        if not rt._is_plausible_compiler_token(tok, windows=windows):
            return None, len(tokens), None
        if i + 1 >= len(tokens):
            return None, len(tokens), None
        resolved_compiler = rt._resolve_compiler_path(tok, effective_dir, windows=windows)
        if resolved_compiler is None:
            return None, len(tokens), None
        return resolved_compiler, i + 1, effective_dir
    return None, len(tokens), None


def _compiler_banner(
    compiler_path: str | None,
    cache: dict[str, str | None],
    *,
    ctx: ModuleContext | None = None,
) -> str | None:
    rt = ctx or default_runtime()
    if not compiler_path:
        return None
    if compiler_path in cache:
        return cache[compiler_path]
    banner: str | None = None
    try:
        proc = rt.subprocess.run(
            [compiler_path, "--version"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            stdin=subprocess.DEVNULL,
            timeout=5,
        )
        if proc.returncode == 0:
            for line in proc.stdout.splitlines():
                line = line.strip()
                if line:
                    banner = line
                    break
    except (OSError, subprocess.SubprocessError):
        banner = None
    cache[compiler_path] = banner
    return banner


def _read_cmake_cxx_compiler_info(
    build_dir: Path,
    *,
    ctx: ModuleContext | None = None,
) -> tuple[str | None, str | None]:
    _ = ctx
    compiler_id: str | None = None
    compiler_version: str | None = None
    cmake_files = build_dir / "CMakeFiles"
    if not cmake_files.is_dir():
        return None, None
    for path in sorted(cmake_files.glob("*/CMakeCXXCompiler.cmake")):
        try:
            text = path.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        m_id = re.search(r'set\s*\(\s*CMAKE_CXX_COMPILER_ID\s+"([^"]+)"\s*\)', text)
        m_ver = re.search(r'set\s*\(\s*CMAKE_CXX_COMPILER_VERSION\s+"([^"]+)"\s*\)', text)
        if m_id:
            compiler_id = m_id.group(1)
        if m_ver:
            compiler_version = m_ver.group(1)
        if compiler_id or compiler_version:
            break
    return compiler_id, compiler_version


__all__ = [
    "_CCACHE_VALUE_FLAGS",
    "_COMPILER_BASENAME_RE",
    "_compiler_banner",
    "_compiler_identity_key",
    "_empty_target_flags",
    "_expand_response_files",
    "_is_existing_dir",
    "_is_literal_at_argument",
    "_is_plausible_compiler_token",
    "_parse_cmake_env_args",
    "_parse_env_args",
    "_read_cmake_cxx_compiler_info",
    "_read_response_file_text",
    "_resolve_compiler_invocation",
    "_resolve_compiler_path",
    "_resolve_path_in_dir",
    "_split_cc_command",
    "_split_cmd_tokens",
    "_split_windows_cmd_tokens",
    "_strip_matching_quotes",
    "_uses_windows_rsp_quoting",
    "_validate_entry_dir",
    "_validate_posix_shell_command",
    "parse_flag_tokens",
]
