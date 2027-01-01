# SPDX-License-Identifier: MIT
"""Wrapper script and README text templates embedded in prebuilt tools archives."""

from __future__ import annotations

SH_WRAPPER = r"""#!/bin/sh
# vehicle-sil-gui: the browser GUI's server (docs/gui.md of vehicle-sil) with the vehicle_sil_launch of these
# tools. Its Python packages (including grpcio and protobuf) are pinned in python/requirements.txt, and matching
# gRPC stubs are bundled under python/vehicle_sil_control/_generated: with uv, `uv run` installs the packages
# (once, in its cache); without uv, install them into a Python 3.11+ venv and set VEHICLE_SIL_PYTHON (Linux).
set -e
invoked="$0"
case "$invoked" in
  */*|*\\*) ;;
  *) invoked=$(command -v -- "$0" 2>/dev/null || printf '%s' "$0") ;;
esac
if [ -L "$invoked" ]; then
  self=$(readlink -f -- "$invoked" 2>/dev/null || printf '%s' "$invoked")
else
  self="$invoked"
fi
case "$self" in
  *\\*) self_dir=$(dirname -- "$self") ;;
  */*) self_dir=${self%/*}; [ -n "$self_dir" ] || self_dir="/" ;;
  *) self_dir="." ;;
esac
tools=$(CDPATH= cd -P -- "$self_dir" && cd .. && pwd -P)
python_dir="$tools/python"
stubs_dir="$python_dir/vehicle_sil_control/_generated"
reqs="$python_dir/requirements.txt"
launch="$tools/bin/vehicle_sil_launch"
uv_python=""
is_msys=0
if [ -f "$launch.exe" ]; then launch="$launch.exe"; fi
if command -v cygpath >/dev/null 2>&1; then
  # MSYS2: the launcher and the Python are Windows programs. uv's own CPython, not MSYS2's MinGW Python, for
  # which PyPI has no wheels of these packages.
  is_msys=1
  python_dir=$(cygpath -w "$python_dir")
  stubs_dir=$(cygpath -w "$stubs_dir")
  reqs=$(cygpath -w "$reqs")
  launch=$(cygpath -w "$launch")
  uv_python="--managed-python"
fi
unset_ci() {
  for _v in "$@"; do
    unset "$_v"
  done
  if [ "$is_msys" -eq 1 ]; then
    for _pair in $(env | sed -n '
      s/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/
      t p
      d
      :p
      h
      y/abcdefghijklmnopqrstuvwxyz/ABCDEFGHIJKLMNOPQRSTUVWXYZ/
      G
      s/\n/=/p
    '); do
      _u=${_pair%%=*}
      _k=${_pair#*=}
      for _v in "$@"; do
        if [ "$_u" = "$_v" ]; then
          unset "$_k" 2>/dev/null || true
        fi
      done
    done
  fi
}
export VEHICLE_SIL_LAUNCH="$launch"
if [ -z "${VEHICLE_SIL_CONTROL_STUBS:-}" ]; then
  export VEHICLE_SIL_CONTROL_STUBS="$stubs_dir"
fi
export PYTHONPATH="$python_dir"
if command -v uv >/dev/null 2>&1; then
  unset_ci PYTHONHOME __PYVENV_LAUNCHER__ VIRTUAL_ENV UV_PYTHON UV_PYTHON_PREFERENCE UV_NO_MANAGED_PYTHON
  rc=0
  uv run --quiet --no-project --no-build $uv_python --python '@PYTHON@' \
    --with-requirements "$reqs" python -X utf8 -P -c "" || rc=$?
  if [ "$rc" -ne 0 ]; then
    echo "vehicle-sil-gui: uv failed before starting Python (exit $rc; tools=$tools, requirements=$reqs, stubs=$VEHICLE_SIL_CONTROL_STUBS, launcher=$VEHICLE_SIL_LAUNCH)." >&2
    if [ -n "$uv_python" ]; then
      echo "vehicle-sil-gui: use this matching unpacked tools directory and wrapper with uv and the bundled requirements ('$reqs'); in MSYS2 install uv with  pacman -S mingw-w64-ucrt-x86_64-uv  (PyPI has no MinGW wheels). If bundled stubs or vehicle_sil_launch do not match, re-unpack a matching tools archive." >&2
    else
      echo "vehicle-sil-gui: use this matching unpacked tools directory and wrapper with uv and the bundled requirements ('$reqs'), or without uv create a Python 3.11+ venv with  python3 -m venv venv && venv/bin/python -m pip install --require-hashes -r \"$reqs\"  and set VEHICLE_SIL_PYTHON=venv/bin/python. If bundled stubs or vehicle_sil_launch do not match, re-unpack a matching tools archive." >&2
    fi
    exit 2
  fi
  exec uv run --quiet --no-project --no-build $uv_python --python '@PYTHON@' \
    --with-requirements "$reqs" python -X utf8 -P -m vehicle_sil_gui "$@"
fi
if [ -n "$uv_python" ]; then
  echo "vehicle-sil-gui: uv is not installed in this MSYS2 shell (tools=$tools, requirements=$reqs, stubs=$VEHICLE_SIL_CONTROL_STUBS, launcher=$VEHICLE_SIL_LAUNCH). Install it with  pacman -S mingw-w64-ucrt-x86_64-uv  (MSYS2's Python cannot install the GUI server's packages: PyPI has no MinGW wheels of them); use this matching unpacked tools directory and wrapper, and re-unpack matching tools if stubs or launcher do not match." >&2
  exit 2
fi
if [ -n "${VEHICLE_SIL_PYTHON:-}" ]; then
  python="$VEHICLE_SIL_PYTHON"
else
  unset_ci PYTHONHOME __PYVENV_LAUNCHER__
  python="python3"
fi
if ! "$python" -X utf8 -P -c 'import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)' >/dev/null 2>&1; then
  echo "vehicle-sil-gui: uv is not installed, and $python (VEHICLE_SIL_PYTHON) is not a usable Python 3.11+ (tools=$tools, requirements=$reqs, stubs=$VEHICLE_SIL_CONTROL_STUBS, launcher=$VEHICLE_SIL_LAUNCH). Use this matching unpacked tools directory and wrapper with uv (https://docs.astral.sh/uv/) and the bundled requirements, or create a Python 3.11+ venv with  python3 -m venv venv && venv/bin/python -m pip install --require-hashes -r \"$reqs\"  and set VEHICLE_SIL_PYTHON=venv/bin/python. If bundled stubs or vehicle_sil_launch do not match, re-unpack a matching tools archive." >&2
  exit 2
fi
exec "$python" -X utf8 -P -m vehicle_sil_gui "$@"
"""

CMD_WRAPPER = r"""@echo off
rem vehicle-sil-gui: the browser GUI's server (docs/gui.md of vehicle-sil) with the vehicle_sil_launch of these
rem tools. Its Python packages (including grpcio and protobuf) are pinned in python\requirements.txt, and matching
rem gRPC stubs are bundled under python\vehicle_sil_control\_generated: with uv, "uv run" installs the packages
rem (once, in its cache); without uv, install them into a Python 3.11+ venv and name it with VEHICLE_SIL_PYTHON.
setlocal
set "ERRORLEVEL="
for %%I in ("%~dp0..") do set "VSIL_TOOLS=%%~fI"
set "VEHICLE_SIL_LAUNCH=%VSIL_TOOLS%\bin\vehicle_sil_launch.exe"
if not defined VEHICLE_SIL_CONTROL_STUBS set "VEHICLE_SIL_CONTROL_STUBS=%VSIL_TOOLS%\python\vehicle_sil_control\_generated"
set "PYTHONPATH=%VSIL_TOOLS%\python"
where uv >nul 2>nul || goto no_uv
set "PYTHONHOME="
set "__PYVENV_LAUNCHER__="
set "VIRTUAL_ENV="
set "UV_PYTHON="
set "UV_PYTHON_PREFERENCE="
set "UV_NO_MANAGED_PYTHON="
call uv run --quiet --no-project --no-build --managed-python --python "@PYTHON@" --with-requirements "%VSIL_TOOLS%\python\requirements.txt" python -X utf8 -P -c ""
if errorlevel 1 goto uv_failed
uv run --quiet --no-project --no-build --managed-python --python "@PYTHON@" --with-requirements "%VSIL_TOOLS%\python\requirements.txt" python -X utf8 -P -m vehicle_sil_gui %*
exit /b %ERRORLEVEL%
:uv_failed
echo vehicle-sil-gui: uv failed before starting Python (tools=%VSIL_TOOLS%, requirements=%VSIL_TOOLS%\python\requirements.txt, stubs=%VEHICLE_SIL_CONTROL_STUBS%, launcher=%VEHICLE_SIL_LAUNCH%). 1>&2
echo vehicle-sil-gui: use this matching unpacked tools directory and wrapper with uv and the bundled requirements, or without uv use a Windows Python 3.11+ (python.org, not MSYS2's) venv:  python -m venv venv  then  venv\Scripts\python.exe -m pip install --require-hashes -r "%VSIL_TOOLS%\python\requirements.txt"  and set VEHICLE_SIL_PYTHON=venv\Scripts\python.exe (if bundled stubs or vehicle_sil_launch do not match, re-unpack a matching tools archive). 1>&2
exit /b 2
:no_uv
if defined VEHICLE_SIL_PYTHON (
  set "VSIL_PY=%VEHICLE_SIL_PYTHON:"=%"
  call :check_gui_python || goto no_python
  goto run_gui_python
)
set "PYTHONHOME="
set "__PYVENV_LAUNCHER__="
for %%C in (python python3) do (
  for /f "delims=" %%P in ('where %%C 2^>nul') do (
    set "VSIL_PY=%%~fP"
    call :check_gui_python && goto run_gui_python
  )
)
set "VSIL_PY=python"
goto no_python
:check_gui_python
call "%VSIL_PY%" -X utf8 -P -c "import sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >nul 2>nul
exit /b %ERRORLEVEL%
:run_gui_python
"%VSIL_PY%" -X utf8 -P -m vehicle_sil_gui %*
exit /b %ERRORLEVEL%
:no_python
echo vehicle-sil-gui: uv is not installed, and %VSIL_PY% (VEHICLE_SIL_PYTHON) is not a usable Python 3.11+ (tools=%VSIL_TOOLS%, requirements=%VSIL_TOOLS%\python\requirements.txt, stubs=%VEHICLE_SIL_CONTROL_STUBS%, launcher=%VEHICLE_SIL_LAUNCH%). Use this matching unpacked tools directory and wrapper with uv (https://docs.astral.sh/uv/) and the bundled requirements, or with a Windows Python 3.11+ (python.org, not MSYS2's) create a venv with  python -m venv venv  then  venv\Scripts\python.exe -m pip install --require-hashes -r "%VSIL_TOOLS%\python\requirements.txt"  and set VEHICLE_SIL_PYTHON=venv\Scripts\python.exe (if bundled stubs or vehicle_sil_launch do not match, re-unpack a matching tools archive). 1>&2
exit /b 2
"""

CONTROL_SH_WRAPPER = r"""#!/bin/sh
# vehicle-sil-control: unified wrapper for the vehicle_sil_control CLI.
# Uses `python -S -P` (via explicit VEHICLE_SIL_PYTHON, .venv, working python3/python, or uv managed Python)
# for offline stdlib/native subcommands without YAML files, and `.venv` or site-packages `python -P` for
# commands requiring PyYAML or gRPC.
set -e
invoked="$0"
case "$invoked" in
  */*|*\\*) ;;
  *) invoked=$(command -v -- "$0" 2>/dev/null || printf '%s' "$0") ;;
esac
case "$invoked" in
  *\\*) invoked_dir=$(dirname -- "$invoked") ;;
  */*) invoked_dir=${invoked%/*}; [ -n "$invoked_dir" ] || invoked_dir="/" ;;
  *) invoked_dir="." ;;
esac
caller_bin=$(CDPATH= cd -- "$invoked_dir" && pwd)
if [ -L "$invoked" ]; then
  self=$(readlink -f -- "$invoked" 2>/dev/null || printf '%s' "$invoked")
  case "$self" in
    *\\*) self_dir=$(dirname -- "$self") ;;
    */*) self_dir=${self%/*}; [ -n "$self_dir" ] || self_dir="/" ;;
    *) self_dir="." ;;
  esac
else
  self_dir="$invoked_dir"
fi
tools=$(CDPATH= cd -P -- "$self_dir" && cd .. && pwd -P)
python_dir="$tools/python"
is_msys=0
uv_managed=""
if command -v cygpath >/dev/null 2>&1; then
  is_msys=1
  uv_managed="--managed-python"
  python_dir=$(cygpath -w "$python_dir")
  sep=";"
else
  sep=":"
fi
unset_ci() {
  for _v in "$@"; do
    unset "$_v"
  done
  if [ "$is_msys" -eq 1 ]; then
    for _pair in $(env | sed -n '
      s/^\([A-Za-z_][A-Za-z0-9_]*\)=.*/\1/
      t p
      d
      :p
      h
      y/abcdefghijklmnopqrstuvwxyz/ABCDEFGHIJKLMNOPQRSTUVWXYZ/
      G
      s/\n/=/p
    '); do
      _u=${_pair%%=*}
      _k=${_pair#*=}
      for _v in "$@"; do
        if [ "$_u" = "$_v" ]; then
          unset "$_k" 2>/dev/null || true
        fi
      done
    done
  fi
}
if [ -n "${PYTHONPATH:-}" ]; then
  export PYTHONPATH="$python_dir$sep$PYTHONPATH"
else
  export PYTHONPATH="$python_dir"
fi

has_yaml=0
has_help=0
subcmd=""
skip_next=0
for arg in "$@"; do
  case "$arg" in
    *.[Yy][Aa][Mm][Ll]|*.[Yy][Mm][Ll]) has_yaml=1 ;;
  esac
  if [ "$skip_next" -eq 1 ]; then
    skip_next=0
    continue
  fi
  case "$arg" in
    --server|--token|--root-cert|--run)
      skip_next=1
      ;;
    --server=*|--token=*|--root-cert=*|--run=*|--json)
      ;;
    -h|--help)
      has_help=1
      if [ -z "$subcmd" ]; then
        subcmd="$arg"
      fi
      ;;
    --version)
      if [ -z "$subcmd" ]; then
        subcmd="$arg"
      fi
      ;;
    -*)
      ;;
    *)
      if [ -z "$subcmd" ]; then
        subcmd="$arg"
      fi
      ;;
  esac
done

use_stdlib=0
if [ "$has_yaml" -eq 0 ]; then
  if [ "$#" -eq 0 ] || [ "$has_help" -eq 1 ]; then
    use_stdlib=1
  else
    case "$subcmd" in
      ""|timeline|-h|--help|--version) use_stdlib=1 ;;
    esac
  fi
fi

check_stdlib_python() {
  cand="$1"
  [ -n "$cand" ] || return 1
  "$cand" -S -P -c 'import re, sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)' >/dev/null 2>&1
}

find_path_python() {
  probe_fn="$1"
  for name in python3 python; do
    old_ifs=$IFS
    IFS=':'
    for dir in $PATH; do
      IFS=$old_ifs
      [ -n "$dir" ] || dir="."
      cand="$dir/$name"
      if [ -f "$cand" ] && [ -x "$cand" ] && "$probe_fn" "$cand"; then
        printf '%s' "$cand"
        return 0
      fi
      if [ "$is_msys" -eq 1 ]; then
        cand_exe="$dir/$name.exe"
        if [ -f "$cand_exe" ] && [ -x "$cand_exe" ] && "$probe_fn" "$cand_exe"; then
          printf '%s' "$cand_exe"
          return 0
        fi
      fi
    done
    IFS=$old_ifs
  done
  return 1
}

run_uv_stdlib() {
  if ! command -v uv >/dev/null 2>&1; then
    return 1
  fi
  unset_ci PYTHONHOME __PYVENV_LAUNCHER__ VIRTUAL_ENV UV_PYTHON UV_PYTHON_PREFERENCE UV_NO_MANAGED_PYTHON
  if ! uv run --quiet --no-project --no-build $uv_managed --python ">=3.11" python -S -P -c \
    'import re, sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)' >/dev/null 2>&1; then
    return 1
  fi
  exec uv run --quiet --no-project --no-build $uv_managed --python ">=3.11" python -S -P -m vehicle_sil_control "$@"
}

if [ "$use_stdlib" -eq 1 ]; then
  if [ -n "${VEHICLE_SIL_PYTHON:-}" ]; then
    if ! check_stdlib_python "$VEHICLE_SIL_PYTHON"; then
      printf 'vehicle-sil-control: VEHICLE_SIL_PYTHON (%s) is not a usable Python 3.11+ (check the executable path and PYTHONHOME).\n' "$VEHICLE_SIL_PYTHON" >&2
      exit 2
    fi
    exec "$VEHICLE_SIL_PYTHON" -S -P -m vehicle_sil_control "$@"
  fi
  unset_ci PYTHONHOME __PYVENV_LAUNCHER__
  for candidate in \
    "$PWD/.venv/bin/python" \
    "$PWD/.venv/bin/python.exe" \
    "$PWD/.venv/Scripts/python.exe" \
    "$tools/.venv/bin/python" \
    "$tools/.venv/bin/python.exe" \
    "$tools/.venv/Scripts/python.exe" \
    "$caller_bin/../../.venv/bin/python" \
    "$caller_bin/../../.venv/bin/python.exe" \
    "$caller_bin/../../.venv/Scripts/python.exe" \
    "$caller_bin/../../../.venv/bin/python" \
    "$caller_bin/../../../.venv/bin/python.exe" \
    "$caller_bin/../../../.venv/Scripts/python.exe" \
    "$tools/../.venv/bin/python" \
    "$tools/../.venv/bin/python.exe" \
    "$tools/../.venv/Scripts/python.exe" \
    "$tools/../../.venv/bin/python" \
    "$tools/../../.venv/bin/python.exe" \
    "$tools/../../.venv/Scripts/python.exe"; do
    if [ -x "$candidate" ] && check_stdlib_python "$candidate"; then
      exec "$candidate" -S -P -m vehicle_sil_control "$@"
    fi
  done
  sys_py=$(find_path_python check_stdlib_python || true)
  if [ -n "$sys_py" ]; then
    exec "$sys_py" -S -P -m vehicle_sil_control "$@"
  fi
  run_uv_stdlib "$@" || true
  echo "vehicle-sil-control: no usable Python 3.11+ or uv managed Python found (checked VEHICLE_SIL_PYTHON, .venv, PATH python3/python, and uv)." >&2
  echo "vehicle-sil-control: install uv (https://docs.astral.sh/uv/) or Python 3.11+, or set VEHICLE_SIL_PYTHON to a Python 3.11+ executable." >&2
  exit 2
fi

need_yaml=0
need_grpc=0
if [ "$has_yaml" -eq 1 ] || [ "$subcmd" = "migrate-check" ]; then
  need_yaml=1
fi
case "$subcmd" in
  peers|show|set|snapshot|operation|time|pause|resume|step|run-until|speed|forget|stop|watch|can|j1939)
    need_grpc=1
    ;;
esac
if [ "$need_yaml" -eq 1 ] && [ "$need_grpc" -eq 1 ]; then
  import_stmt="import yaml, grpc"
elif [ "$need_yaml" -eq 1 ]; then
  import_stmt="import yaml"
elif [ "$need_grpc" -eq 1 ]; then
  import_stmt="import grpc"
else
  import_stmt=""
fi

check_python() {
  cand="$1"
  [ -n "$cand" ] || return 1
  if [ -z "$import_stmt" ]; then
    "$cand" -P -c 'import re, sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)' >/dev/null 2>&1
    return $?
  fi
  "$cand" -P -c "import sys; sys.version_info >= (3, 11) or sys.exit(1); $import_stmt" >/dev/null 2>&1
}

py=""
if [ -n "${VEHICLE_SIL_PYTHON:-}" ]; then
  if check_python "$VEHICLE_SIL_PYTHON"; then
    py="$VEHICLE_SIL_PYTHON"
  elif ! check_stdlib_python "$VEHICLE_SIL_PYTHON"; then
    printf 'vehicle-sil-control: VEHICLE_SIL_PYTHON (%s) is not a usable Python 3.11+ (check the executable path and PYTHONHOME).\n' "$VEHICLE_SIL_PYTHON" >&2
    exit 2
  fi
else
  unset_ci PYTHONHOME __PYVENV_LAUNCHER__
  for candidate in \
    "$PWD/.venv/bin/python" \
    "$PWD/.venv/bin/python.exe" \
    "$PWD/.venv/Scripts/python.exe" \
    "$tools/.venv/bin/python" \
    "$tools/.venv/bin/python.exe" \
    "$tools/.venv/Scripts/python.exe" \
    "$caller_bin/../../.venv/bin/python" \
    "$caller_bin/../../.venv/bin/python.exe" \
    "$caller_bin/../../.venv/Scripts/python.exe" \
    "$caller_bin/../../../.venv/bin/python" \
    "$caller_bin/../../../.venv/bin/python.exe" \
    "$caller_bin/../../../.venv/Scripts/python.exe" \
    "$tools/../.venv/bin/python" \
    "$tools/../.venv/bin/python.exe" \
    "$tools/../.venv/Scripts/python.exe" \
    "$tools/../../.venv/bin/python" \
    "$tools/../../.venv/bin/python.exe" \
    "$tools/../../.venv/Scripts/python.exe"; do
    if [ -x "$candidate" ] && check_python "$candidate"; then
      py="$candidate"
      break
    fi
  done
  if [ -z "$py" ]; then
    py=$(find_path_python check_python || true)
  fi
  if [ -z "$py" ] && [ -z "$import_stmt" ]; then
    run_uv_stdlib "$@" || true
    echo "vehicle-sil-control: no usable Python 3.11+ or uv managed Python found (checked VEHICLE_SIL_PYTHON, .venv, PATH python3/python, and uv)." >&2
    echo "vehicle-sil-control: install uv (https://docs.astral.sh/uv/) or Python 3.11+, or set VEHICLE_SIL_PYTHON to a Python 3.11+ executable." >&2
    exit 2
  fi
fi

if [ -z "$py" ]; then
  reqs="$tools/python/requirements-control.txt"
  if [ "$is_msys" -eq 1 ]; then
    reqs=$(cygpath -w "$reqs")
  fi
  printf 'vehicle-sil-control: missing Python dependencies (%s).\n' "$import_stmt" >&2
  printf '%s\n' "Run: python3 get_tools.py --setup-venv" >&2
  printf '%s\n' "Or set VEHICLE_SIL_PYTHON to a Python 3.11+ with the control dependencies installed." >&2
  printf 'Or install directly: python3 -m pip install --require-hashes -r "%s"\n' "$reqs" >&2
  exit 2
fi
exec "$py" -P -m vehicle_sil_control "$@"
"""

CONTROL_CMD_WRAPPER = r"""@echo off
rem vehicle-sil-control: unified wrapper for the vehicle_sil_control CLI.
setlocal
set "ERRORLEVEL="
for %%I in ("%~dp0..") do set "VSIL_TOOLS=%%~fI"
if defined PYTHONPATH (
  set "PYTHONPATH=%VSIL_TOOLS%\python;%PYTHONPATH%"
) else (
  set "PYTHONPATH=%VSIL_TOOLS%\python"
)
set "VSIL_HAS_YAML=0"
set "VSIL_HAS_HELP=0"
set "VSIL_ARGC=0"
set "VSIL_SUBCMD="
set "VSIL_SKIP_NEXT=0"

:arg_loop
if [%1]==[] goto arg_done
set /a VSIL_ARGC+=1
if "%~1"=="" (
  if "%VSIL_SKIP_NEXT%"=="1" set "VSIL_SKIP_NEXT=0"
  goto arg_next
)
if /I "%~x1"==".yaml" set "VSIL_HAS_YAML=1"
if /I "%~x1"==".yml" set "VSIL_HAS_YAML=1"
if "%VSIL_SKIP_NEXT%"=="1" (
  set "VSIL_SKIP_NEXT=0"
  goto arg_next
)
set "VSIL_ARG=%~1"
if "%VSIL_ARG%"=="--server" (set "VSIL_SKIP_NEXT=1" & goto arg_next)
if "%VSIL_ARG%"=="--token" (set "VSIL_SKIP_NEXT=1" & goto arg_next)
if "%VSIL_ARG%"=="--root-cert" (set "VSIL_SKIP_NEXT=1" & goto arg_next)
if "%VSIL_ARG%"=="--run" (set "VSIL_SKIP_NEXT=1" & goto arg_next)
if "%VSIL_ARG:~0,9%"=="--server=" goto arg_next
if "%VSIL_ARG:~0,8%"=="--token=" goto arg_next
if "%VSIL_ARG:~0,12%"=="--root-cert=" goto arg_next
if "%VSIL_ARG:~0,6%"=="--run=" goto arg_next
if "%VSIL_ARG%"=="--json" goto arg_next
if "%VSIL_ARG%"=="-h" set "VSIL_HAS_HELP=1"
if "%VSIL_ARG%"=="--help" set "VSIL_HAS_HELP=1"
if not defined VSIL_SUBCMD (
  if "%VSIL_ARG%"=="-h" set "VSIL_SUBCMD=-h"
  if "%VSIL_ARG%"=="--help" set "VSIL_SUBCMD=--help"
  if "%VSIL_ARG%"=="--version" set "VSIL_SUBCMD=--version"
  if not "%VSIL_ARG:~0,1%"=="-" set "VSIL_SUBCMD=%VSIL_ARG%"
)
:arg_next
shift
goto arg_loop

:arg_done
set "VSIL_STDLIB=0"
if "%VSIL_HAS_YAML%"=="0" (
  if "%VSIL_ARGC%"=="0" set "VSIL_STDLIB=1"
  if "%VSIL_HAS_HELP%"=="1" set "VSIL_STDLIB=1"
  if not defined VSIL_SUBCMD set "VSIL_STDLIB=1"
  if "%VSIL_SUBCMD%"=="timeline" set "VSIL_STDLIB=1"
  if "%VSIL_SUBCMD%"=="-h" set "VSIL_STDLIB=1"
  if "%VSIL_SUBCMD%"=="--help" set "VSIL_STDLIB=1"
  if "%VSIL_SUBCMD%"=="--version" set "VSIL_STDLIB=1"
)

if "%VSIL_STDLIB%"=="1" goto resolve_stdlib

set "VSIL_NEED_YAML=0"
set "VSIL_NEED_GRPC=0"
if "%VSIL_HAS_YAML%"=="1" set "VSIL_NEED_YAML=1"
if "%VSIL_SUBCMD%"=="migrate-check" set "VSIL_NEED_YAML=1"
for %%S in (peers show set snapshot operation time pause resume step run-until speed forget stop watch can j1939) do (
  if "%VSIL_SUBCMD%"=="%%S" set "VSIL_NEED_GRPC=1"
)
set "VSIL_IMPORT="
if "%VSIL_NEED_YAML%"=="1" if "%VSIL_NEED_GRPC%"=="1" set "VSIL_IMPORT=import yaml, grpc"
if "%VSIL_NEED_YAML%"=="1" if "%VSIL_NEED_GRPC%"=="0" set "VSIL_IMPORT=import yaml"
if "%VSIL_NEED_YAML%"=="0" if "%VSIL_NEED_GRPC%"=="1" set "VSIL_IMPORT=import grpc"

if defined VEHICLE_SIL_PYTHON (
  set "VSIL_PY=%VEHICLE_SIL_PYTHON:"=%"
  call :try_python && goto run_full
  call :try_stdlib_python || goto bad_explicit_python
  goto missing_deps
)
set "PYTHONHOME="
set "__PYVENV_LAUNCHER__="
for %%P in (
  ".venv\Scripts\python.exe"
  ".venv\bin\python.exe"
  "%VSIL_TOOLS%\.venv\Scripts\python.exe"
  "%VSIL_TOOLS%\.venv\bin\python.exe"
  "%~dp0..\..\.venv\Scripts\python.exe"
  "%~dp0..\..\.venv\bin\python.exe"
  "%~dp0..\..\..\.venv\Scripts\python.exe"
  "%~dp0..\..\..\.venv\bin\python.exe"
  "%VSIL_TOOLS%\..\.venv\Scripts\python.exe"
  "%VSIL_TOOLS%\..\.venv\bin\python.exe"
  "%VSIL_TOOLS%\..\..\.venv\Scripts\python.exe"
  "%VSIL_TOOLS%\..\..\.venv\bin\python.exe"
) do (
  if exist "%%~fP" (
    set "VSIL_PY=%%~fP"
    call :try_python && goto run_full
  )
)
for %%C in (python python3) do (
  for /f "delims=" %%P in ('where %%C 2^>nul') do (
    set "VSIL_PY=%%~fP"
    call :try_python && goto run_full
  )
)
if not defined VSIL_IMPORT goto try_uv_stdlib
goto missing_deps

:resolve_stdlib
if defined VEHICLE_SIL_PYTHON (
  set "VSIL_PY=%VEHICLE_SIL_PYTHON:"=%"
  call :try_stdlib_python || goto bad_explicit_python
  goto run_stdlib
)
set "PYTHONHOME="
set "__PYVENV_LAUNCHER__="
for %%P in (
  ".venv\Scripts\python.exe"
  ".venv\bin\python.exe"
  "%VSIL_TOOLS%\.venv\Scripts\python.exe"
  "%VSIL_TOOLS%\.venv\bin\python.exe"
  "%~dp0..\..\.venv\Scripts\python.exe"
  "%~dp0..\..\.venv\bin\python.exe"
  "%~dp0..\..\..\.venv\Scripts\python.exe"
  "%~dp0..\..\..\.venv\bin\python.exe"
  "%VSIL_TOOLS%\..\.venv\Scripts\python.exe"
  "%VSIL_TOOLS%\..\.venv\bin\python.exe"
  "%VSIL_TOOLS%\..\..\.venv\Scripts\python.exe"
  "%VSIL_TOOLS%\..\..\.venv\bin\python.exe"
) do (
  if exist "%%~fP" (
    set "VSIL_PY=%%~fP"
    call :try_stdlib_python && goto run_stdlib
  )
)
for %%C in (python python3) do (
  for /f "delims=" %%P in ('where %%C 2^>nul') do (
    set "VSIL_PY=%%~fP"
    call :try_stdlib_python && goto run_stdlib
  )
)
goto try_uv_stdlib

:try_uv_stdlib
where uv >nul 2>nul || goto missing_stdlib_runtime
set "VIRTUAL_ENV="
set "UV_PYTHON="
set "UV_PYTHON_PREFERENCE="
set "UV_NO_MANAGED_PYTHON="
call uv run --quiet --no-project --no-build --managed-python --python ">=3.11" python -S -P -c "import re, sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >nul 2>nul
if errorlevel 1 goto missing_stdlib_runtime
uv run --quiet --no-project --no-build --managed-python --python ">=3.11" python -S -P -m vehicle_sil_control %*
exit /b %ERRORLEVEL%

:try_stdlib_python
call "%VSIL_PY%" -S -P -c "import re, sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >nul 2>nul
exit /b %ERRORLEVEL%

:try_python
if not defined VSIL_IMPORT (
  call "%VSIL_PY%" -P -c "import re, sys; raise SystemExit(0 if sys.version_info >= (3, 11) else 1)" >nul 2>nul
  exit /b %ERRORLEVEL%
)
call "%VSIL_PY%" -P -c "import sys; sys.version_info >= (3, 11) or sys.exit(1); %VSIL_IMPORT%" >nul 2>nul
exit /b %ERRORLEVEL%

:run_stdlib
"%VSIL_PY%" -S -P -m vehicle_sil_control %*
exit /b %ERRORLEVEL%

:run_full
"%VSIL_PY%" -P -m vehicle_sil_control %*
exit /b %ERRORLEVEL%

:bad_explicit_python
echo vehicle-sil-control: VEHICLE_SIL_PYTHON (%VSIL_PY%) is not a usable Python 3.11+ (check the executable path and PYTHONHOME). 1>&2
exit /b 2

:missing_stdlib_runtime
echo vehicle-sil-control: no usable Python 3.11+ or uv managed Python found (checked VEHICLE_SIL_PYTHON, .venv, PATH python/python3, and uv). 1>&2
echo vehicle-sil-control: install uv (https://docs.astral.sh/uv/) or Python 3.11+, or set VEHICLE_SIL_PYTHON to a Python 3.11+ executable. 1>&2
exit /b 2

:missing_deps
echo vehicle-sil-control: missing Python dependencies (%VSIL_IMPORT%). 1>&2
echo Run: python get_tools.py --setup-venv 1>&2
echo Or set VEHICLE_SIL_PYTHON to a Python 3.11+ with the control dependencies installed. 1>&2
echo Or install directly: python -m pip install --require-hashes -r "%VSIL_TOOLS%\python\requirements-control.txt" 1>&2
exit /b 2
"""

SOCKETCAN_ROW = ("| `bin/vehicle_sil_socketcan_bridge` | the SocketCAN bridge between a SIL Kit CAN network and a CAN interface of this "
                 "computer (a CAN adapter, or a virtual one such as `vcan0`); it needs no privileges and sets nothing on the "
                 "interface: `vehicle_sil_launch run --connect <network>=<interface>` starts it from here (`--interface <name>`, `--list-targets` by hand) |\n")

README_PYTHON_POSIX = """The Control API client (`Control`, gRPC) from Python: put `<tools>/python` on `PYTHONPATH` and run with
`python/requirements-control.txt`:

    PYTHONPATH=<tools>/python uv run --no-project --no-build --python '{python_versions}' \\
      --with-requirements <tools>/python/requirements-control.txt python -P your_script.py

`Launch`, `Serve`, and offline `Timeline` / `timeline` CLI (`summary`, `can`, `j1939`, `export --format asc`, and `.dbc`/canonical `.json` `--codec`) need no `requirements-control.txt` (zero gRPC; JSON-only timelines use only Python's standard library, binary `.canlog` sidecars and `--codec` lazily load the bundled `vehicle_sil_can_log_c` under `python/vehicle_sil_control/_native/`, and `.yaml`/`.yml` codecs require PyYAML without `-S` — e.g. `python3 -m vehicle_sil_control ...` or `uv run --no-project --with pyyaml python -m ...`; always keep `*.timeline.json` and `*.canlog` paired when sharing, as sidecars are verified and read only when `can_log` is declared):

    PYTHONPATH=<tools>/python python3 -S your_launcher_script.py

Inspect legacy YAML files before upgrading to YAML 1.2 Core (`migrate-check` and `.yaml`/`.yml` codecs use PyYAML, which is included in `python/requirements-control.txt` as well as `requirements.txt`):

    PYTHONPATH=<tools>/python uv run --no-project --no-build --python '{python_versions}' \\
      --with-requirements <tools>/python/requirements-control.txt python -P -m vehicle_sil_control migrate-check simulation.yaml"""

README_PYTHON_WINDOWS = """The Control API client (`Control`, gRPC) from Python (Command Prompt; in MSYS2 bash, use `PYTHONPATH=<tools>/python`
and `/` paths, keeping `--managed-python`):

    set "PYTHONPATH=<tools>\\python"
    uv run --no-project --no-build --managed-python --python "{python_versions}" --with-requirements <tools>\\python\\requirements-control.txt python -P your_script.py

`Launch`, `Serve`, and offline `Timeline` / `timeline` CLI (`summary`, `can`, `j1939`, `export --format asc`, and `.dbc`/canonical `.json` `--codec`) need no `requirements-control.txt` (zero gRPC; JSON-only timelines use only Python's standard library, binary `.canlog` sidecars and `--codec` lazily load the bundled `vehicle_sil_can_log_c` under `python/vehicle_sil_control/_native/`, and `.yaml`/`.yml` codecs require PyYAML without `-S` — e.g. `python3 -m vehicle_sil_control ...` or `uv run --no-project --with pyyaml python -m ...`; always keep `*.timeline.json` and `*.canlog` paired when sharing, as sidecars are verified and read only when `can_log` is declared):

    set "PYTHONPATH=<tools>\\python"
    python -S your_launcher_script.py

Inspect legacy YAML files before upgrading to YAML 1.2 Core (`migrate-check` and `.yaml`/`.yml` codecs use PyYAML, which is included in `python\\requirements-control.txt` as well as `requirements.txt`):

    set "PYTHONPATH=<tools>\\python"
    uv run --no-project --no-build --managed-python --python "{python_versions}" --with-requirements <tools>\\python\\requirements-control.txt python -P -m vehicle_sil_control migrate-check simulation.yaml"""

README = """# vehicle-sil {version} tools ({platform})

Prebuilt tools of vehicle-sil {version}: the launcher and the browser GUI. Build your ECUs with the same
vehicle-sil version (the ECU project template: GIT_TAG v{version}).

| Path | What |
|---|---|
| `bin/vehicle_sil_launch{exe}` | checks and runs a simulation configuration (`check`, `run`, `run --scenario`, `run --control`, `test`; `serve` keeps one launcher for several runs) |
| `bin/vehicle_sil_can_bus_simulator{exe}` | the simple CAN network simulator (arbitration, transmission time, selective CAN fault injection): `vehicle_sil_launch` starts it from here when a run declares `faults` rules |
| `bin/vehicle_sil_ethernet_bridge{exe}` | the Ethernet bridge between a SIL Kit Ethernet network and a network interface of this computer: `vehicle_sil_launch run --connect <network>=<interface>` starts it from here. Its `npcap` (Windows) and `pcap` (Linux) backends need Npcap or libpcap installed, which this archive does not contain; `packet` and `tap` (Linux) need nothing. The Vector XL CAN bridge is not in this archive: build it with the Vector XL Driver Library and put it next to `vehicle_sil_launch` or in a directory on PATH |
{socketcan_row}| `bin/vehicle-sil-gui`{cmd} | the browser GUI's server, with the launcher above (needs Python 3.11+; with uv, `uv run` installs its packages) |
| `bin/vehicle-sil-control`{cmd} | unified Control/timeline CLI wrapper (resolves `python/` into `PYTHONPATH`; uses Python `-S -P` for offline stdlib/native commands without `.yaml`/`.yml`, or `.venv`/Python `-P` for gRPC and YAML) |
| `python/` | the GUI server (`vehicle_sil_gui`, with the built screen, the timeline page and the client files) and the Control API client (`vehicle_sil_control`, with its gRPC stubs and bundled `vehicle_sil_can_log_c` native library under `vehicle_sil_control/_native/` for binary `.canlog` queries); `requirements.txt` pins the GUI server and client packages with hashes, and `requirements-control.txt` pins the Control API client packages (`grpcio`, `protobuf`, and `PyYAML` for `.yaml` codecs and `migrate-check`; `Launch`, `Serve`, and JSON/inline `Timeline` need no extra packages) |
| `client/vehicle-sil-gui-{{client,ui,can,low,protocol,elements,panel}}.mjs` + `client/chunks/` | the GUI client library, UI/CAN/low/protocol/panel subpaths, and `<vsil-*>` custom elements as common-chunk ES modules; the GUI server serves them under `/vsil/`. For an external HTML page or Node.js script without a build step, reference `client/` directly or copy the entire `client/` folder (including `chunks/`) next to your HTML/script and `import {{ connect }} from './client/vehicle-sil-gui-client.mjs'` |
| `client/vehicle-sil-elements.css` | optional zero-build baseline stylesheet for `<vsil-*>` parts (also served at `/vsil/vehicle-sil-elements.css`) |
| `client/panel.d.ts` | standalone TypeScript declarations for zero-build custom dashboard panels importing `definePanel` from `/vsil/vehicle-sil-gui-panel.mjs` (also served at `/vsil/panel.d.ts`; includes a `tsconfig.json` example for `tsc --noEmit --checkJs`) |
| `client/vehicle-sil-gui-client-{version}.tgz` | the same library as an npm package with its types: `npm install <this file>`, then `import ... from '@vehicle-sil/gui-client'` |
| `client/README.md`, `README.ja.md` | API reference and custom-element guide for `@vehicle-sil/gui-client` (English and Japanese) |
| `client/vehicle-sil-timeline.js`, `.d.ts` | the element `<vehicle-sil-timeline>`, which draws a scenario run's timeline on a screen of your own: `<script src>` it, or import it (the npm package has it as `@vehicle-sil/gui-client/timeline`); the GUI server serves it as `timeline/vehicle-sil-timeline.js` |
| `gui_starter/` | a screen of your own to start from (parts in HTML and a short script; it loads the library and the parts from the GUI server's `vsil/`, so it has no copy of them): `vehicle-sil-gui --web gui_starter simulation.yaml` |
| `include/vehicle_sil/scenario/derived_plugin_v1.h` | pure C99 ABI header for derived variable plugins (`--derived` / `--allow-derived-plugin`): compile with `-I<tools>/include` (`-Itools/current/include`) |
| `schema/` | the JSON Schemas of the configuration (`simulation.schema.json`), of a standalone peer definition (`peer.schema.json`, `vehicle_sil_peer: 1`), of a derived variable plugin manifest (`derived.schema.json`, `vehicle_sil_derived: 1`), of a scenario (`scenario.schema.json`), of a scenario template (`scenario-template.schema.json`), of a CAN/J1939 signal codec YAML (`codec.schema.json`, `vehicle_sil_codec: 1`; canonical JSON codecs use `schema_version: 1`), of a request file of `vehicle_sil_launch run --request` (`run-request.schema.json`), of `<configuration>.dashboard.yaml` (`dashboard.schema.json`), and of `vehicle-sil.yaml` (`project.schema.json`), and of the files that `vehicle_sil_launch run --scenario --timeline` (`timeline.schema.json`) and `vehicle_sil_launch run --control-metrics` (`control-metrics.schema.json`) write (for tools that read them): an editor with a YAML language server completes and checks a file whose first line is `# yaml-language-server: $schema=<path of the schema>`. `get_tools.py` of the project template copies them to the project's `schema/` |
| `protocol/` | offline machine-readable contracts for the GUI server API: `openapi.yaml` (OpenAPI 3.1.0, covering all `/api/*` HTTP operations) and Draft 2020-12 JSON Schemas under `schemas/` for WebSocket frames and `vehicle-sil-gui --json` |
| `skills/` | official user-facing agent skills (`vehicle-sil-scenarios`, `vehicle-sil-debug`, `vehicle-sil-probe`, `vehicle-sil-ecu`, `vehicle-sil-gui`) for AI coding agents; copy `skills/vehicle-sil-*` into your project's `.agents/skills/` (for Claude Code, also link them under `.claude/skills/`, e.g. `ln -s ../../.agents/skills/<name> .claude/skills/<name>`) |
| `LICENSE`, `THIRD_PARTY_NOTICES.md`, `licenses/` | the license of vehicle-sil and the notices and license texts of what these tools contain |

Put `bin` on PATH, then, next to your simulation.yaml:

    vehicle_sil_launch check simulation.yaml
    vehicle_sil_launch run simulation.yaml --scenario scenarios/<file>.yaml
    vehicle-sil-gui simulation.yaml
    vehicle-sil-gui --web <your built screen, or gui_starter> simulation.yaml

{python_usage}

To use the bundled agent skills in an existing project, copy `skills/vehicle-sil-*` into `<project>/.agents/skills/`
(projects created from the template already include them there). When upgrading via `get_tools.py`, `.agents/skills/`
is left untouched so local edits and links are preserved—review any local changes and copy `skills/vehicle-sil-*` into
`<project>/.agents/skills/` to update. For Claude Code, link each skill under `.claude/skills/<name>`
(`ln -s ../../.agents/skills/<name> .claude/skills/<name>`).

Documentation: https://github.com/rahanahu/vehicle-sil/tree/v{version} (README.md, docs/howto/first-ecu.md,
docs/simulation-run.md, docs/gui.md, docs/gui-screens.md, docs/gui-custom-screen.md, docs/control-api.md,
docs/ai-workflow.md, docs/derived-plugins.md, docs/ethernet-bridge.md).
"""

__all__ = [
    "CMD_WRAPPER",
    "CONTROL_CMD_WRAPPER",
    "CONTROL_SH_WRAPPER",
    "README",
    "README_PYTHON_POSIX",
    "README_PYTHON_WINDOWS",
    "SH_WRAPPER",
    "SOCKETCAN_ROW",
]
