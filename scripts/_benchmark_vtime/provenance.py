# SPDX-License-Identifier: MIT
"""Build flag provenance, git/submodule/patch dependency provenance, and host provenance."""

from __future__ import annotations

import hashlib
import json
import ntpath
import platform
import re
import subprocess
from pathlib import Path, PurePosixPath, PureWindowsPath
from typing import Any

from . import ModuleContext, default_runtime

_GIT_DISCOVERY_ENV_VARS = frozenset({
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_COMMON_DIR",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_PREFIX",
    "GIT_IMPLICIT_WORK_TREE",
    "GIT_NAMESPACE",
    "GIT_SUPER_PREFIX",
    "GIT_CEILING_DIRECTORIES",
    "GIT_DISCOVERY_ACROSS_FILESYSTEM",
})

_MSYS_DRIVE_PATH_RE = re.compile(r"^(?:/cygdrive)?/([A-Za-z])(/.*|$)", re.IGNORECASE)


def parse_cmake_cache(cache_path: Path, *, ctx: ModuleContext | None = None) -> dict[str, str]:
    _ = ctx
    values: dict[str, str] = {}
    if not cache_path.is_file():
        return values
    for raw in cache_path.read_text(encoding="utf-8", errors="replace").splitlines():
        line = raw.strip()
        if not line or line.startswith(("#", "//")):
            continue
        m = re.match(r"^([A-Za-z0-9_.-]+):[^=]+=(.*)$", line)
        if m:
            values[m.group(1)] = m.group(2)
    return values


def _cache_bool(cache: dict[str, str], key: str, *, ctx: ModuleContext | None = None) -> bool | None:
    _ = ctx
    if key not in cache:
        return None
    val = cache[key].strip().upper()
    if val in ("ON", "TRUE", "1", "YES"):
        return True
    if val in ("OFF", "FALSE", "0", "NO", ""):
        return False
    return None


def _is_path_within(path: Path, parent: Path, *, ctx: ModuleContext | None = None) -> bool:
    _ = ctx
    try:
        return path.resolve().is_relative_to(parent.resolve())
    except OSError:
        return False


def _compute_flags_warning(
    cmake_build_type: str | None,
    flags_source: str,
    targets: dict[str, dict[str, Any]],
    bench_ecu_build_info: dict[str, Any] | None,
    *,
    build_dir: Path | None = None,
    launcher_path: Path | None = None,
    bench_ecu_path: Path | None = None,
    ambiguous_targets: list[str] | None = None,
    unreadable_rsp_targets: dict[str, list[str]] | None = None,
    malformed_cc_targets: list[str] | None = None,
    extra_warnings: list[str] | None = None,
    ctx: ModuleContext | None = None,
) -> str | None:
    rt = ctx or default_runtime()
    warnings: list[str] = list(extra_warnings) if extra_warnings else []
    malformed_list = list(malformed_cc_targets) if malformed_cc_targets else []
    malformed_set = set(malformed_list)
    if malformed_list:
        warnings.append(f"malformed compile_commands.json command for {', '.join(malformed_list)}")
    ambiguous_list = list(ambiguous_targets) if ambiguous_targets else []
    ambiguous_set = set(ambiguous_list)
    if ambiguous_list:
        warnings.append(f"ambiguous compile_commands.json entries for {', '.join(ambiguous_list)}")
    unreadable_rsp_map = dict(unreadable_rsp_targets) if unreadable_rsp_targets else {}
    unreadable_rsp_set = set(unreadable_rsp_map)
    if unreadable_rsp_map:
        details = ", ".join(
            f"{name} ({', '.join(refs)})" if refs else name
            for name, refs in unreadable_rsp_map.items()
        )
        warnings.append(f"unreadable response file(s) in compile_commands.json for {details}")
    if build_dir is not None:
        if launcher_path is not None and not rt._is_path_within(launcher_path, build_dir):
            warnings.append(f"--launcher ({launcher_path}) resolves outside build_dir ({build_dir})")
        if bench_ecu_path is not None and not rt._is_path_within(bench_ecu_path, build_dir):
            warnings.append(f"--bench-ecu ({bench_ecu_path}) resolves outside build_dir ({build_dir})")
    if (
        cmake_build_type
        and cmake_build_type.lower() == "release"
        and bench_ecu_build_info is not None
        and bench_ecu_build_info.get("ndebug") is False
    ):
        warnings.append("CMAKE_BUILD_TYPE=Release but vehicle_sil_bench_ecu compiled without NDEBUG")
    if flags_source != "unavailable":
        if flags_source == "compile_commands.json":
            missing_tus = [
                name
                for name, info in targets.items()
                if info["optimization_flags"] is None
                and name not in ambiguous_set
                and name not in unreadable_rsp_set
                and name not in malformed_set
            ]
            if missing_tus:
                warnings.append(f"missing target TU(s) in compile_commands.json: {', '.join(missing_tus)}")

        opt_levels = {
            name: info["effective_opt_level"]
            for name, info in targets.items()
            if info["optimization_flags"] is not None
        }
        if opt_levels and len(set(opt_levels.values())) > 1:
            warnings.append(f"targets compiled with differing effective optimization levels: {opt_levels}")
        if cmake_build_type and cmake_build_type.lower() == "release":
            unopt = [
                f"{name}={lvl}"
                for name, lvl in opt_levels.items()
                if lvl in (None, "-O0", "-Og", "/Od")
            ]
            if unopt:
                warnings.append(f"CMAKE_BUILD_TYPE=Release but non-optimized flags detected ({', '.join(unopt)})")
            san = [
                f"{name}={info['sanitizers']}"
                for name, info in targets.items()
                if info["sanitizers"]
            ]
            if san:
                warnings.append(f"CMAKE_BUILD_TYPE=Release but sanitizers are enabled ({', '.join(san)})")

        be_flags = targets.get("vehicle_sil_bench_ecu", {})
        if bench_ecu_build_info is not None and be_flags.get("optimization_flags") is not None:
            eff_opt = be_flags["effective_opt_level"]
            flags_optimized = eff_opt not in (None, "-O0", "/Od")
            opt_macro = bench_ecu_build_info.get("optimize_macro")
            if isinstance(opt_macro, int) and not isinstance(opt_macro, bool):
                if flags_optimized and opt_macro == 0:
                    warnings.append(
                        f"vehicle_sil_bench_ecu compile flags say {eff_opt} but --bench-build-info reports optimize_macro=0"
                    )
                elif not flags_optimized and opt_macro > 0:
                    warnings.append(
                        f"vehicle_sil_bench_ecu compile flags say {eff_opt} but --bench-build-info reports optimize_macro={opt_macro}"
                    )
            info_ndebug = bench_ecu_build_info.get("ndebug")
            if isinstance(info_ndebug, bool) and be_flags["ndebug"] is not None and info_ndebug != be_flags["ndebug"]:
                warnings.append(
                    f"vehicle_sil_bench_ecu compile flags ndebug={be_flags['ndebug']} conflicts with --bench-build-info ndebug={info_ndebug}"
                )
            info_cid = bench_ecu_build_info.get("compiler_id")
            if info_cid and be_flags["compiler_id"] and info_cid != be_flags["compiler_id"]:
                warnings.append(
                    f"vehicle_sil_bench_ecu compiler_id={be_flags['compiler_id']} conflicts with --bench-build-info compiler_id={info_cid}"
                )
            info_sans = {str(s) for s in (bench_ecu_build_info.get("sanitizers") or [])}
            flag_sans = {s.split("=", 1)[1] for s in (be_flags["sanitizers"] or []) if "=" in s}
            missing_in_flags = sorted(info_sans - flag_sans)
            missing_in_bin = sorted((flag_sans & {"address", "thread"}) - info_sans)
            if missing_in_flags or missing_in_bin:
                warnings.append(
                    f"vehicle_sil_bench_ecu sanitizers conflict: flags={sorted(flag_sans)} vs --bench-build-info={sorted(info_sans)}"
                )
    return "; ".join(warnings) if warnings else None


def extract_build_provenance(
    build_dir: Path | None,
    bench_ecu_build_info: dict[str, Any] | None,
    *,
    is_windows: bool | None = None,
    launcher_path: Path | None = None,
    bench_ecu_path: Path | None = None,
    ctx: ModuleContext | None = None,
) -> tuple[dict[str, Any], dict[str, str]]:
    """Extract compiler and effective optimization flags from compile_commands.json or CMakeCache.txt."""
    rt = ctx or default_runtime()
    windows = (rt.os.name == "nt") if is_windows is None else is_windows
    cache_vals: dict[str, str] = {}
    cmake_build_type: str | None = None
    compiler_id_cmake: str | None = None
    compiler_ver_cmake: str | None = None
    banner_cache: dict[str, str | None] = {}

    if build_dir is not None and build_dir.is_dir():
        cache_vals = rt.parse_cmake_cache(build_dir / "CMakeCache.txt")
        bt = cache_vals.get("CMAKE_BUILD_TYPE", "").strip()
        cmake_build_type = bt or None
        compiler_id_cmake, compiler_ver_cmake = rt._read_cmake_cxx_compiler_info(build_dir)

    targets: dict[str, dict[str, Any]] = {name: rt._empty_target_flags() for name in rt.TARGET_TU_SUFFIXES}
    flags_source = "unavailable"
    ambiguous_targets: list[str] = []
    unreadable_rsp_targets: dict[str, list[str]] = {}
    malformed_cc_targets: list[str] = []
    extra_warnings: list[str] = []
    block_cache_fallback = False

    cc_path = (build_dir / "compile_commands.json") if build_dir is not None else None
    if cc_path is not None and (cc_path.exists() or cc_path.is_symlink()):
        entries: Any = None
        if cc_path.is_file():
            try:
                entries = json.loads(cc_path.read_text(encoding="utf-8", errors="replace"))
            except (OSError, json.JSONDecodeError):
                entries = None
        if not isinstance(entries, list) or not all(isinstance(e, dict) for e in entries):
            extra_warnings.append("unreadable or invalid compile_commands.json")
            block_cache_fallback = True
        else:
            matched_entries: dict[str, list[tuple[PurePosixPath | PureWindowsPath, dict[str, Any]]]] = {
                name: [] for name in rt.TARGET_TU_SUFFIXES
            }
            unreadable_rsps_by_target: dict[str, list[str]] = {
                name: [] for name in rt.TARGET_TU_SUFFIXES
            }
            malformed_by_target: set[str] = set()
            has_invalid_file_entry = False
            for entry in entries:
                file_raw = entry.get("file")
                if not isinstance(file_raw, str) or not file_raw.strip():
                    has_invalid_file_entry = True
                    continue
                file_str = file_raw.replace("\\", "/")
                for target_name, suffix in rt.TARGET_TU_SUFFIXES.items():
                    if file_str.endswith("/" + suffix) or file_str == suffix:
                        entry_dir = rt._validate_entry_dir(entry.get("directory"), windows=windows)
                        if entry_dir is None:
                            malformed_by_target.add(target_name)
                            continue
                        if "arguments" in entry:
                            raw_args = entry["arguments"]
                            if not (
                                isinstance(raw_args, list)
                                and raw_args
                                and all(isinstance(x, str) for x in raw_args)
                            ):
                                malformed_by_target.add(target_name)
                                continue
                            tokens = (
                                [rt._strip_matching_quotes(x) for x in raw_args]
                                if windows
                                else list(raw_args)
                            )
                        elif "command" in entry:
                            raw_cmd = entry["command"]
                            if not isinstance(raw_cmd, str) or not raw_cmd.strip():
                                malformed_by_target.add(target_name)
                                continue
                            try:
                                tokens = rt._split_cc_command(raw_cmd, windows)
                            except ValueError:
                                malformed_by_target.add(target_name)
                                continue
                        else:
                            malformed_by_target.add(target_name)
                            continue
                        compiler_path, arg_start, effective_dir = rt._resolve_compiler_invocation(
                            tokens, entry_dir, windows=windows
                        )
                        if compiler_path is None or effective_dir is None:
                            malformed_by_target.add(target_name)
                            continue
                        rsp_win = rt._uses_windows_rsp_quoting(compiler_path, compiler_id_cmake, windows)
                        expanded_args, unreadable_rsps = rt._expand_response_files(
                            tokens[arg_start:], effective_dir, windows, rsp_windows=rsp_win
                        )
                        for ref in unreadable_rsps:
                            if ref not in unreadable_rsps_by_target[target_name]:
                                unreadable_rsps_by_target[target_name].append(ref)
                        parsed = rt.parse_flag_tokens(expanded_args)
                        entry_flags = {
                            "compiler_id": compiler_id_cmake,
                            "compiler_version": compiler_ver_cmake,
                            "compiler_banner": rt._compiler_banner(compiler_path, banner_cache),
                            **parsed,
                        }
                        matched_entries[target_name].append(
                            (rt._compiler_identity_key(compiler_path, windows=windows), entry_flags)
                        )
            if has_invalid_file_entry:
                extra_warnings.append("malformed entry in compile_commands.json (missing or non-string file)")
                block_cache_fallback = True
            unambiguous_any = False
            for target_name in rt.TARGET_TU_SUFFIXES:
                target_matches = matched_entries[target_name]
                if target_name in malformed_by_target:
                    malformed_cc_targets.append(target_name)
                    if target_matches:
                        first = target_matches[0]
                        if not all(match == first for match in target_matches[1:]):
                            ambiguous_targets.append(target_name)
                    if unreadable_rsps_by_target[target_name]:
                        unreadable_rsp_targets[target_name] = unreadable_rsps_by_target[target_name]
                    continue
                if not target_matches:
                    continue
                target_unreadable = unreadable_rsps_by_target[target_name]
                first = target_matches[0]
                all_equal = all(match == first for match in target_matches[1:])
                if target_unreadable:
                    unreadable_rsp_targets[target_name] = target_unreadable
                    if not all_equal:
                        ambiguous_targets.append(target_name)
                    continue
                if all_equal:
                    targets[target_name] = first[1]
                    unambiguous_any = True
                else:
                    ambiguous_targets.append(target_name)
            if unambiguous_any:
                flags_source = "compile_commands.json"

    is_multi_config = bool(cache_vals.get("CMAKE_CONFIGURATION_TYPES", "").strip()) and cmake_build_type is None
    if (
        flags_source == "unavailable"
        and not block_cache_fallback
        and not malformed_cc_targets
        and not ambiguous_targets
        and not unreadable_rsp_targets
        and cache_vals
        and not is_multi_config
    ):
        base_flags = cache_vals.get("CMAKE_CXX_FLAGS", "")
        type_key = f"CMAKE_CXX_FLAGS_{cmake_build_type.upper()}" if cmake_build_type else ""
        type_flags = cache_vals.get(type_key, "") if type_key else ""
        combined = f"{base_flags} {type_flags}".strip()
        compiler_path = cache_vals.get("CMAKE_CXX_COMPILER") or None
        try:
            tokens = rt._split_cmd_tokens(combined, windows) if combined else []
        except ValueError:
            extra_warnings.append("malformed CMAKE_CXX_FLAGS in CMakeCache.txt")
        else:
            rsp_win = rt._uses_windows_rsp_quoting(compiler_path, compiler_id_cmake, windows)
            expanded_tokens, cache_unreadable = rt._expand_response_files(
                tokens, build_dir, windows, rsp_windows=rsp_win
            )
            if cache_unreadable:
                extra_warnings.append(
                    f"unreadable response file(s) in CMakeCache.txt ({', '.join(cache_unreadable)})"
                )
            else:
                flags_source = "cmake_cache"
                san_cache = [
                    s.strip()
                    for s in cache_vals.get("VEHICLE_SIL_SANITIZERS", "").split(";")
                    if s.strip()
                ]
                for san in san_cache:
                    tok = f"-fsanitize={san}"
                    if tok not in expanded_tokens:
                        expanded_tokens.append(tok)
                parsed = rt.parse_flag_tokens(expanded_tokens)
                banner = rt._compiler_banner(compiler_path, banner_cache)
                for target_name in rt.TARGET_TU_SUFFIXES:
                    targets[target_name] = {
                        "compiler_id": compiler_id_cmake,
                        "compiler_version": compiler_ver_cmake,
                        "compiler_banner": banner,
                        **parsed,
                    }

    build_dir_str: str | None = None
    if build_dir is not None:
        build_dir_str = rt.verify_common.rel(build_dir.resolve(), rt.ROOT)

    warning = rt._compute_flags_warning(
        cmake_build_type,
        flags_source,
        targets,
        bench_ecu_build_info,
        build_dir=build_dir,
        launcher_path=launcher_path,
        bench_ecu_path=bench_ecu_path,
        ambiguous_targets=ambiguous_targets,
        unreadable_rsp_targets=unreadable_rsp_targets,
        malformed_cc_targets=malformed_cc_targets,
        extra_warnings=extra_warnings,
    )
    return (
        {
            "build_dir": build_dir_str,
            "cmake_build_type": cmake_build_type,
            "flags_source": flags_source,
            "flags_warning": warning,
            "targets": targets,
            "bench_ecu_build_info": bench_ecu_build_info,
        },
        cache_vals,
    )


def _sanitized_git_env(*, ctx: ModuleContext | None = None) -> dict[str, str]:
    rt = ctx or default_runtime()
    return {k: v for k, v in rt.os.environ.items() if k.upper() not in _GIT_DISCOVERY_ENV_VARS}


def _git_output(args: list[str], cwd: Path | None = None, *, ctx: ModuleContext | None = None) -> str | None:
    rt = ctx or default_runtime()
    try:
        proc = rt.subprocess.run(
            ["git", *args],
            cwd=rt.ROOT if cwd is None else cwd,
            env=rt._sanitized_git_env(),
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            stdin=subprocess.DEVNULL,
            timeout=5,
        )
        if proc.returncode == 0:
            return proc.stdout.strip()
    except (OSError, subprocess.SubprocessError):
        pass
    return None


def _msys_to_windows_path(raw: str, *, ctx: ModuleContext | None = None) -> str:
    _ = ctx
    m = _MSYS_DRIVE_PATH_RE.match(raw)
    if not m:
        return raw
    drive, rest = m.group(1), m.group(2)
    return f"{drive.upper()}:{rest or '/'}"


def _cygpath_to_windows(raw: str, *, ctx: ModuleContext | None = None) -> str | None:
    rt = ctx or default_runtime()
    cygpath = rt.shutil.which("cygpath")
    if not cygpath:
        return None
    try:
        proc = rt.subprocess.run(
            [cygpath, "-w", raw],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            stdin=subprocess.DEVNULL,
            timeout=5,
        )
        if proc.returncode == 0:
            out = proc.stdout.strip()
            if out:
                return out
    except (OSError, subprocess.SubprocessError):
        pass
    return None


def _normalize_git_path(
    raw: str,
    cwd: Path,
    *,
    is_windows: bool | None = None,
    ctx: ModuleContext | None = None,
) -> Path | PureWindowsPath:
    """Normalize a path printed by git (handling MSYS2 /c/..., /tmp/..., /home/... paths on Windows)."""
    rt = ctx or default_runtime()
    windows = (rt.os.name == "nt") if is_windows is None else is_windows
    text = raw
    if windows and raw.startswith("/") and not raw.startswith("//"):
        converted = rt._cygpath_to_windows(raw)
        text = converted if converted is not None else rt._msys_to_windows_path(raw)
        if text.startswith("/") and not text.startswith("//"):
            raise ValueError(f"unmapped POSIX git path on Windows: {raw}")
    if windows and rt.sys.platform != "win32":
        win_path = PureWindowsPath(text)
        if not win_path.is_absolute():
            win_path = PureWindowsPath(str(cwd)) / win_path
        return PureWindowsPath(ntpath.normpath(str(win_path)))
    path = rt.Path(text)
    if not path.is_absolute():
        path = cwd / path
    return path.resolve()


def _path_compare_key(
    path: Path | PureWindowsPath,
    *,
    is_windows: bool | None = None,
    ctx: ModuleContext | None = None,
) -> str:
    rt = ctx or default_runtime()
    windows = (rt.os.name == "nt") if is_windows is None else is_windows
    if windows:
        if rt.sys.platform == "win32":
            return rt.os.path.normcase(str(rt.Path(path).resolve()))
        return ntpath.normcase(ntpath.normpath(str(path)))
    return str(rt.Path(path).resolve())


def _same_path(
    a: Path | PureWindowsPath | None,
    b: Path | PureWindowsPath | None,
    *,
    is_windows: bool | None = None,
    ctx: ModuleContext | None = None,
) -> bool:
    rt = ctx or default_runtime()
    if a is None or b is None:
        return False
    windows = (rt.os.name == "nt") if is_windows is None else is_windows
    if not (windows and rt.sys.platform != "win32"):
        try:
            if rt.os.path.samefile(a, b):
                return True
        except OSError:
            pass
    return rt._path_compare_key(a, is_windows=is_windows) == rt._path_compare_key(b, is_windows=is_windows)


def _resolved_git_path(
    cwd: Path,
    rev_parse_flag: str,
    *,
    is_windows: bool | None = None,
    ctx: ModuleContext | None = None,
) -> Path | PureWindowsPath | None:
    rt = ctx or default_runtime()
    raw = rt._git_output(["rev-parse", rev_parse_flag], cwd=cwd)
    if not raw:
        return None
    try:
        return rt._normalize_git_path(raw, cwd, is_windows=is_windows)
    except (OSError, ValueError):
        return None


def _resolved_git_dir(
    cwd: Path,
    *,
    is_windows: bool | None = None,
    ctx: ModuleContext | None = None,
) -> Path | PureWindowsPath | None:
    rt = ctx or default_runtime()
    return rt._resolved_git_path(cwd, "--git-dir", is_windows=is_windows)


def _resolved_git_common_dir(
    cwd: Path,
    *,
    is_windows: bool | None = None,
    ctx: ModuleContext | None = None,
) -> Path | PureWindowsPath | None:
    rt = ctx or default_runtime()
    return rt._resolved_git_path(cwd, "--git-common-dir", is_windows=is_windows)


def _collect_repo_and_dependency_provenance(
    launcher_version_info: dict[str, Any],
    cache_vals: dict[str, str],
    *,
    root: Path | None = None,
    ctx: ModuleContext | None = None,
) -> tuple[dict[str, Any], dict[str, Any]]:
    rt = ctx or default_runtime()
    repo_root = rt.ROOT if root is None else root
    git_commit = rt._git_output(["rev-parse", "HEAD"], cwd=repo_root)
    git_dirty: bool | None = None
    if git_commit is not None:
        try:
            proc = rt.subprocess.run(
                ["git", "diff", "--quiet", "HEAD"],
                cwd=repo_root,
                env=rt._sanitized_git_env(),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=5,
            )
            git_dirty = proc.returncode != 0
        except (OSError, subprocess.SubprocessError):
            git_dirty = None

    features = sorted(str(f) for f in launcher_version_info.get("features", []))
    repo_info = {
        "git_commit": git_commit,
        "git_dirty": git_dirty,
        "vehicle_sil_version": str(launcher_version_info.get("vehicle_sil", "unknown")),
        "launcher_features": features,
    }

    silkit_dir = repo_root / "external" / "sil-kit"
    silkit_commit: str | None = None
    silkit_tag: str | None = None
    if (silkit_dir / ".git").exists():
        show_prefix = rt._git_output(["rev-parse", "--show-prefix"], cwd=silkit_dir)
        silkit_git_dir = rt._resolved_git_dir(silkit_dir)
        parent_git_dir = rt._resolved_git_dir(repo_root)
        silkit_common_dir = rt._resolved_git_common_dir(silkit_dir)
        parent_common_dir = rt._resolved_git_common_dir(repo_root)
        parent_is_git = git_commit is not None or (repo_root / ".git").exists()
        parent_dirs_ok = not parent_is_git or (
            parent_git_dir is not None and parent_common_dir is not None
        )
        if (
            show_prefix == ""
            and silkit_git_dir is not None
            and silkit_common_dir is not None
            and parent_dirs_ok
        ):
            try:
                is_own_repo = (
                    not rt._same_path(silkit_dir, repo_root)
                    and not rt._same_path(silkit_git_dir, parent_git_dir)
                    and not rt._same_path(silkit_common_dir, parent_common_dir)
                )
            except OSError:
                is_own_repo = False
            if is_own_repo:
                silkit_commit = rt._git_output(["rev-parse", "HEAD"], cwd=silkit_dir)
                silkit_tag = rt._git_output(["describe", "--tags", "--exact-match"], cwd=silkit_dir)

    patches: list[dict[str, str]] = []
    patch_dir = repo_root / "patches" / "sil-kit"
    if patch_dir.is_dir():
        for p in sorted(patch_dir.glob("*.patch")):
            digest = hashlib.sha256(p.read_bytes()).hexdigest()
            patches.append({"name": p.name, "sha256": digest})

    deps_info = {
        "sil_kit": {
            "submodule_commit": silkit_commit,
            "tag": silkit_tag,
            "patches": patches,
            "static_linked": rt._cache_bool(cache_vals, "VEHICLE_SIL_STATIC"),
        },
        "control_server_built": "control-server" in features,
    }
    return repo_info, deps_info


def _collect_host_provenance(*, ctx: ModuleContext | None = None) -> dict[str, Any]:
    rt = ctx or default_runtime()
    cpu_model: str | None = None
    if rt.sys.platform.startswith("linux"):
        cpuinfo = rt.Path("/proc/cpuinfo")
        if cpuinfo.is_file():
            for line in cpuinfo.read_text(encoding="utf-8", errors="replace").splitlines():
                if line.lower().startswith("model name"):
                    _, _, val = line.partition(":")
                    val = val.strip()
                    if val:
                        cpu_model = val
                        break
    elif rt.sys.platform == "darwin":
        try:
            proc = rt.subprocess.run(
                ["sysctl", "-n", "machdep.cpu.brand_string"],
                capture_output=True,
                text=True,
                stdin=subprocess.DEVNULL,
                timeout=3,
            )
            if proc.returncode == 0 and proc.stdout.strip():
                cpu_model = proc.stdout.strip()
        except (OSError, subprocess.SubprocessError):
            pass
    if not cpu_model:
        cpu_model = platform.processor() or None

    return {
        "os": platform.system(),
        "os_release": platform.release(),
        "arch": platform.machine(),
        "cpu_model": cpu_model,
        "cpu_logical_count": rt.os.cpu_count(),
        "python_version": platform.python_version(),
    }


def _os_load1(*, ctx: ModuleContext | None = None) -> float | None:
    rt = ctx or default_runtime()
    if rt.os.name == "nt" or not hasattr(rt.os, "getloadavg"):
        return None
    try:
        return round(float(rt.os.getloadavg()[0]), 3)
    except OSError:
        return None


__all__ = [
    "_GIT_DISCOVERY_ENV_VARS",
    "_MSYS_DRIVE_PATH_RE",
    "_cache_bool",
    "_collect_host_provenance",
    "_collect_repo_and_dependency_provenance",
    "_compute_flags_warning",
    "_cygpath_to_windows",
    "_git_output",
    "_is_path_within",
    "_msys_to_windows_path",
    "_normalize_git_path",
    "_os_load1",
    "_path_compare_key",
    "_resolved_git_common_dir",
    "_resolved_git_dir",
    "_resolved_git_path",
    "_same_path",
    "_sanitized_git_env",
    "extract_build_provenance",
    "parse_cmake_cache",
]
