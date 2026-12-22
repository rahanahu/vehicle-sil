# SPDX-License-Identifier: MIT
#
# Host-runnable tests for cmake/VehicleSilCopyDlls.cmake, cmake/VehicleSilResolveRuntimeDeps.cmake,
# and the Windows runtime DLL / objdump / target-scoping helpers in cmake/VehicleSilHelpers.cmake.
# Invoked by CTest with cmake -P:
#   -DROOT=<repo root>
#   -DWORK=<scratch directory>
#   [-DPYTHON=<python executable for parallel contention check>]
#   [-DCXX_COMPILER=<CMAKE_CXX_COMPILER>]
#   [-DCXX_COMPILER_ID=<CMAKE_CXX_COMPILER_ID>]
#   [-DOBJ_DUMP=<CMAKE_OBJDUMP>]
#   [-DSYSROOT=<CMAKE_SYSROOT>]
cmake_minimum_required(VERSION 3.21)

foreach(_var ROOT WORK)
  if(NOT DEFINED ${_var} OR "${${_var}}" STREQUAL "")
    message(FATAL_ERROR "test_copy_dlls.cmake: ${_var} is required")
  endif()
endforeach()

set(_script "${ROOT}/cmake/VehicleSilCopyDlls.cmake")
file(REMOVE_RECURSE "${WORK}")
file(MAKE_DIRECTORY "${WORK}")

# Collapse whitespace (including CMake FATAL_ERROR line wrapping at ~79 columns)
# before matching multi-word diagnostic messages.
function(_normalize_ws out_var text)
  string(REGEX REPLACE "[ \t\r\n]+" " " _norm "${text}")
  set(${out_var} "${_norm}" PARENT_SCOPE)
endfunction()
_normalize_ws(_wrap_probe "resolved DLL 'D:/a/_temp/msys64/ucrt64/bin/libgcc_s_seh-1.dll' is outside trusted\n    directories:\n")
if(NOT _wrap_probe MATCHES "is outside trusted directories")
  message(FATAL_ERROR "_normalize_ws failed to match wrapped diagnostic: ${_wrap_probe}")
endif()

# --- 1. Empty DLL list after `--` is a clean no-op (VEHICLE_SIL_STATIC=ON behavior) ---
set(_empty_dest "${WORK}/empty_dest")
set(_empty_lock "${WORK}/empty_lock")
execute_process(
  COMMAND "${CMAKE_COMMAND}" "-DDEST_DIR=${_empty_dest}" "-DLOCK_DIR=${_empty_lock}" -P "${_script}" --
  RESULT_VARIABLE _rc OUTPUT_VARIABLE _out ERROR_VARIABLE _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "empty DLL list failed (${_rc}): ${_out}\n${_err}")
endif()
if(EXISTS "${_empty_dest}" OR EXISTS "${_empty_lock}")
  message(FATAL_ERROR "empty DLL list must not create DEST_DIR or LOCK_DIR")
endif()

# --- 2. Multiple DLLs including spaces, deduplication (first wins), lock in LOCK_DIR only ---
set(_src_a "${WORK}/src a")
set(_src_b "${WORK}/src b")
set(_dest "${WORK}/dest dir")
set(_lock "${WORK}/lock dir")
file(MAKE_DIRECTORY "${_src_a}" "${_src_b}")
file(WRITE "${_src_a}/alpha.dll" "ALPHA-V1")
file(WRITE "${_src_a}/beta with space.dll" "BETA-V1")
file(WRITE "${_src_a}/dup.dll" "FIRST-DUP")
file(WRITE "${_src_b}/DUP.DLL" "SECOND-DUP")

execute_process(
  COMMAND "${CMAKE_COMMAND}" "-DDEST_DIR=${_dest}" "-DLOCK_DIR=${_lock}" -P "${_script}" --
          "${_src_a}/alpha.dll" "${_src_a}/beta with space.dll" "${_src_a}/dup.dll" "${_src_b}/DUP.DLL"
  RESULT_VARIABLE _rc OUTPUT_VARIABLE _out ERROR_VARIABLE _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "basic copy failed (${_rc}): ${_out}\n${_err}")
endif()

file(READ "${_dest}/alpha.dll" _got_a)
file(READ "${_dest}/beta with space.dll" _got_b)
file(READ "${_dest}/dup.dll" _got_dup)
if(NOT _got_a STREQUAL "ALPHA-V1" OR NOT _got_b STREQUAL "BETA-V1" OR NOT _got_dup STREQUAL "FIRST-DUP")
  message(FATAL_ERROR "copied contents mismatch: a='${_got_a}' b='${_got_b}' dup='${_got_dup}'")
endif()
file(GLOB _dest_locks "${_dest}/*.lock")
if(_dest_locks)
  message(FATAL_ERROR "lock file must not be written inside DEST_DIR: ${_dest_locks}")
endif()
file(GLOB _lock_files "${_lock}/vehicle_sil_dll_*.lock")
list(LENGTH _lock_files _lock_count)
if(NOT _lock_count EQUAL 1)
  message(FATAL_ERROR "expected 1 lock file in LOCK_DIR, found ${_lock_count}: ${_lock_files}")
endif()

# --- 3. Update when source changes (ONLY_IF_DIFFERENT) and same-file no-op ---
file(WRITE "${_src_a}/alpha.dll" "ALPHA-V2")
execute_process(
  COMMAND "${CMAKE_COMMAND}" "-DDEST_DIR=${_dest}" "-DLOCK_DIR=${_lock}" -P "${_script}" --
          "${_src_a}/alpha.dll" "${_dest}/beta with space.dll"
  RESULT_VARIABLE _rc OUTPUT_VARIABLE _out ERROR_VARIABLE _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "update/same-file copy failed (${_rc}): ${_out}\n${_err}")
endif()
file(READ "${_dest}/alpha.dll" _got_a2)
file(READ "${_dest}/beta with space.dll" _got_b2)
if(NOT _got_a2 STREQUAL "ALPHA-V2" OR NOT _got_b2 STREQUAL "BETA-V1")
  message(FATAL_ERROR "update/same-file mismatch: a='${_got_a2}' b='${_got_b2}'")
endif()

# --- 4. Error handling: missing source DLL and missing DEST_DIR ---
execute_process(
  COMMAND "${CMAKE_COMMAND}" "-DDEST_DIR=${_dest}" "-DLOCK_DIR=${_lock}" -P "${_script}" -- "${_src_a}/missing.dll"
  RESULT_VARIABLE _rc OUTPUT_VARIABLE _out ERROR_VARIABLE _err)
_normalize_ws(_msg "${_out}\n${_err}")
if(_rc EQUAL 0 OR NOT _msg MATCHES "runtime DLL not found")
  message(FATAL_ERROR "expected missing DLL error, got rc=${_rc}: ${_out}\n${_err}")
endif()

execute_process(
  COMMAND "${CMAKE_COMMAND}" -P "${_script}" -- "${_src_a}/alpha.dll"
  RESULT_VARIABLE _rc OUTPUT_VARIABLE _out ERROR_VARIABLE _err)
_normalize_ws(_msg "${_out}\n${_err}")
if(_rc EQUAL 0 OR NOT _msg MATCHES "-DDEST_DIR=<dir> is required")
  message(FATAL_ERROR "expected missing DEST_DIR error, got rc=${_rc}: ${_out}\n${_err}")
endif()

execute_process(
  COMMAND "${CMAKE_COMMAND}" "-DDEST_DIR=${_dest}" "-DLOCK_DIR=${_lock}" -P "${_script}" "${_src_a}/alpha.dll"
  RESULT_VARIABLE _rc OUTPUT_VARIABLE _out ERROR_VARIABLE _err)
_normalize_ws(_msg "${_out}\n${_err}")
if(_rc EQUAL 0 OR NOT _msg MATCHES "unexpected argument")
  message(FATAL_ERROR "expected missing '--' separator error, got rc=${_rc}: ${_out}\n${_err}")
endif()

if(UNIX)
  set(_colon_src "${WORK}/src:colon")
  set(_colon_dest "${WORK}/dest:colon")
  file(MAKE_DIRECTORY "${_colon_src}")
  file(WRITE "${_colon_src}/gamma.dll" "GAMMA-COLON")
  execute_process(
    COMMAND "${CMAKE_COMMAND}" "-DDEST_DIR=${_colon_dest}" "-DLOCK_DIR=${_lock}" -P "${_script}" --
            "${_colon_src}/gamma.dll"
    RESULT_VARIABLE _rc OUTPUT_VARIABLE _out ERROR_VARIABLE _err)
  if(NOT _rc EQUAL 0)
    message(FATAL_ERROR "colon-path copy failed (${_rc}): ${_out}\n${_err}")
  endif()
  file(READ "${_colon_dest}/gamma.dll" _got_gamma)
  if(NOT _got_gamma STREQUAL "GAMMA-COLON")
    message(FATAL_ERROR "colon-path mismatch: got '${_got_gamma}'")
  endif()
endif()

# --- 5. Parallel lock contention (4 concurrent workers targeting the same DEST_DIR) ---
if(DEFINED PYTHON AND NOT "${PYTHON}" STREQUAL "")
  set(_par_dest "${WORK}/parallel_dest")
  set(_par_lock "${WORK}/parallel_lock")
  set(_par_py
    "import concurrent.futures, pathlib, subprocess, sys\n"
    "cmake, script, dest, lock = sys.argv[1:5]\n"
    "dlls = sys.argv[5:]\n"
    "def run(_):\n"
    "    p = subprocess.run([cmake, f'-DDEST_DIR={dest}', f'-DLOCK_DIR={lock}', '-P', script, '--', *dlls], capture_output=True, text=True)\n"
    "    if p.returncode != 0:\n"
    "        raise RuntimeError(f'rc={p.returncode} out={p.stdout} err={p.stderr}')\n"
    "with concurrent.futures.ThreadPoolExecutor(max_workers=4) as ex:\n"
    "    list(ex.map(run, range(6)))\n"
    "for d in dlls:\n"
    "    src = pathlib.Path(d)\n"
    "    dst = pathlib.Path(dest) / src.name\n"
    "    assert dst.read_bytes() == src.read_bytes(), f'mismatch for {src.name}'\n"
    "assert not list(pathlib.Path(dest).glob('*.lock'))\n")
  string(CONCAT _par_code ${_par_py})
  execute_process(
    COMMAND "${PYTHON}" -c "${_par_code}" "${CMAKE_COMMAND}" "${_script}" "${_par_dest}" "${_par_lock}"
            "${_src_a}/alpha.dll" "${_src_a}/beta with space.dll" "${_src_a}/dup.dll"
    RESULT_VARIABLE _rc OUTPUT_VARIABLE _out ERROR_VARIABLE _err)
  if(NOT _rc EQUAL 0)
    message(FATAL_ERROR "parallel lock contention test failed (${_rc}): ${_out}\n${_err}")
  endif()
endif()

# --- 6. MinGW runtime DLL resolution fallbacks (_vehicle_sil_find_mingw_runtime_dlls) ---
if(UNIX)
  include("${ROOT}/cmake/VehicleSilHelpers.cmake")

  function(_write_fake_compiler path content)
    file(WRITE "${path}" "#!/bin/sh\n${content}\n")
    file(CHMOD "${path}" PERMISSIONS OWNER_READ OWNER_WRITE OWNER_EXECUTE)
  endfunction()

  # 6a. GNU direct -print-file-name=<dll>
  set(_c1 "${WORK}/case_direct")
  file(MAKE_DIRECTORY "${_c1}/dlls")
  file(WRITE "${_c1}/dlls/libstdc++-6.dll" "s")
  file(WRITE "${_c1}/dlls/libgcc_s_seh-1.dll" "g")
  file(WRITE "${_c1}/dlls/libwinpthread-1.dll" "p")
  _write_fake_compiler("${_c1}/fake-g++"
"case \"\$1\" in
  -print-file-name=libstdc++-6.dll) echo '${_c1}/dlls/libstdc++-6.dll' ;;
  -print-file-name=libgcc_s_seh-1.dll) echo '${_c1}/dlls/libgcc_s_seh-1.dll' ;;
  -print-file-name=libwinpthread-1.dll) echo '${_c1}/dlls/libwinpthread-1.dll' ;;
  -print-file-name=*) echo \"\${1#-print-file-name=}\" ;;
  -print-sysroot) echo '' ;;
esac")
  _vehicle_sil_find_mingw_runtime_dlls("${_c1}/fake-g++" "GNU" "" "" _got)
  set(_want "${_c1}/dlls/libstdc++-6.dll;${_c1}/dlls/libgcc_s_seh-1.dll;${_c1}/dlls/libwinpthread-1.dll")
  if(NOT _got STREQUAL _want)
    message(FATAL_ERROR "case 6a mismatch:\n  got:  ${_got}\n  want: ${_want}")
  endif()

  # 6b. GNU sysroot/bin fallback
  set(_c2 "${WORK}/case_sysroot")
  file(MAKE_DIRECTORY "${_c2}/sysroot/bin")
  file(WRITE "${_c2}/sysroot/bin/libstdc++-6.dll" "s")
  file(WRITE "${_c2}/sysroot/bin/libgcc_s_dw2-1.dll" "g")
  file(WRITE "${_c2}/sysroot/bin/libwinpthread-1.dll" "p")
  _write_fake_compiler("${_c2}/fake-g++"
"case \"\$1\" in
  -print-sysroot) echo '${_c2}/sysroot' ;;
  -print-file-name=*) echo \"\${1#-print-file-name=}\" ;;
esac")
  _vehicle_sil_find_mingw_runtime_dlls("${_c2}/fake-g++" "GNU" "" "" _got)
  set(_want "${_c2}/sysroot/bin/libstdc++-6.dll;${_c2}/sysroot/bin/libgcc_s_dw2-1.dll;${_c2}/sysroot/bin/libwinpthread-1.dll")
  if(NOT _got STREQUAL _want)
    message(FATAL_ERROR "case 6b mismatch:\n  got:  ${_got}\n  want: ${_want}")
  endif()

  # 6c. GNU static-archive ../bin fallback
  set(_c3 "${WORK}/case_archive")
  file(MAKE_DIRECTORY "${_c3}/tc/lib" "${_c3}/tc/bin")
  file(WRITE "${_c3}/tc/lib/libstdc++.a" "a")
  file(WRITE "${_c3}/tc/bin/libstdc++-6.dll" "s")
  file(WRITE "${_c3}/tc/bin/libgcc_s_sjlj-1.dll" "g")
  file(WRITE "${_c3}/tc/bin/libwinpthread-1.dll" "p")
  _write_fake_compiler("${_c3}/fake-g++"
"case \"\$1\" in
  -print-file-name=libstdc++.a) echo '${_c3}/tc/lib/libstdc++.a' ;;
  -print-file-name=*) echo \"\${1#-print-file-name=}\" ;;
  -print-sysroot) echo '' ;;
esac")
  _vehicle_sil_find_mingw_runtime_dlls("${_c3}/fake-g++" "GNU" "" "" _got)
  set(_want "${_c3}/tc/bin/libstdc++-6.dll;${_c3}/tc/bin/libgcc_s_sjlj-1.dll;${_c3}/tc/bin/libwinpthread-1.dll")
  if(NOT _got STREQUAL _want)
    message(FATAL_ERROR "case 6c mismatch:\n  got:  ${_got}\n  want: ${_want}")
  endif()

  # 6d. GNU implicit link directories fallback
  set(_c4 "${WORK}/case_implicit")
  file(MAKE_DIRECTORY "${_c4}/imp/lib" "${_c4}/imp/bin")
  file(WRITE "${_c4}/imp/bin/libstdc++-6.dll" "s")
  file(WRITE "${_c4}/imp/bin/libgcc_s_seh-1.dll" "g")
  file(WRITE "${_c4}/imp/bin/libwinpthread-1.dll" "p")
  _write_fake_compiler("${_c4}/fake-g++"
"case \"\$1\" in
  -print-file-name=*) echo \"\${1#-print-file-name=}\" ;;
  -print-sysroot) echo '' ;;
esac")
  _vehicle_sil_find_mingw_runtime_dlls("${_c4}/fake-g++" "GNU" "${_c4}/imp/lib" "" _got)
  set(_want "${_c4}/imp/bin/libstdc++-6.dll;${_c4}/imp/bin/libgcc_s_seh-1.dll;${_c4}/imp/bin/libwinpthread-1.dll")
  if(NOT _got STREQUAL _want)
    message(FATAL_ERROR "case 6d mismatch:\n  got:  ${_got}\n  want: ${_want}")
  endif()

  # 6e. GNU compiler REALPATH parent fallback (through symlink, with spaces in path)
  set(_c5 "${WORK}/case realpath")
  file(MAKE_DIRECTORY "${_c5}/real bin" "${_c5}/sym bin")
  file(WRITE "${_c5}/real bin/libstdc++-6.dll" "s")
  file(WRITE "${_c5}/real bin/libgcc_s_seh-1.dll" "g")
  file(WRITE "${_c5}/real bin/libwinpthread-1.dll" "p")
  _write_fake_compiler("${_c5}/real bin/fake-g++"
"case \"\$1\" in
  -print-file-name=*) echo \"\${1#-print-file-name=}\" ;;
  -print-sysroot) echo '' ;;
esac")
  file(CREATE_LINK "${_c5}/real bin/fake-g++" "${_c5}/sym bin/fake-g++" SYMBOLIC)
  _vehicle_sil_find_mingw_runtime_dlls("${_c5}/sym bin/fake-g++" "GNU" "" "" _got)
  set(_want "${_c5}/real bin/libstdc++-6.dll;${_c5}/real bin/libgcc_s_seh-1.dll;${_c5}/real bin/libwinpthread-1.dll")
  if(NOT _got STREQUAL _want)
    message(FATAL_ERROR "case 6e mismatch:\n  got:  ${_got}\n  want: ${_want}")
  endif()

  # 6f. Clang + libc++ resolution (CLANG64: libc++.dll, libunwind.dll, libwinpthread-1.dll only)
  set(_c6 "${WORK}/case_clang_libcxx")
  file(MAKE_DIRECTORY "${_c6}/bin")
  file(WRITE "${_c6}/bin/libc++.dll" "c")
  file(WRITE "${_c6}/bin/libunwind.dll" "u")
  file(WRITE "${_c6}/bin/libwinpthread-1.dll" "p")
  file(WRITE "${_c6}/bin/libstdc++-6.dll" "unused-gnu")
  _write_fake_compiler("${_c6}/bin/fake-clang++"
"case \"\$1\" in
  -print-file-name=*) echo \"\${1#-print-file-name=}\" ;;
  -print-sysroot) echo '' ;;
esac")
  _vehicle_sil_find_mingw_runtime_dlls("${_c6}/bin/fake-clang++" "Clang" "" "c++;mingw32;moldname" _got)
  set(_want "${_c6}/bin/libc++.dll;${_c6}/bin/libunwind.dll;${_c6}/bin/libwinpthread-1.dll")
  if(NOT _got STREQUAL _want)
    message(FATAL_ERROR "case 6f mismatch:\n  got:  ${_got}\n  want: ${_want}")
  endif()

  # 6g. Clang + libstdc++ resolution (UCRT64 clang++: stdc++ in implicit link libraries)
  set(_c7 "${WORK}/case_clang_libstdcxx")
  file(MAKE_DIRECTORY "${_c7}/bin")
  file(WRITE "${_c7}/bin/libstdc++-6.dll" "s")
  file(WRITE "${_c7}/bin/libgcc_s_seh-1.dll" "g")
  file(WRITE "${_c7}/bin/libwinpthread-1.dll" "p")
  _write_fake_compiler("${_c7}/bin/fake-clang++"
"case \"\$1\" in
  -print-file-name=*) echo \"\${1#-print-file-name=}\" ;;
  -print-sysroot) echo '' ;;
esac")
  _vehicle_sil_find_mingw_runtime_dlls("${_c7}/bin/fake-clang++" "Clang" "" "stdc++;mingw32;gcc_s;gcc" _got)
  set(_want "${_c7}/bin/libstdc++-6.dll;${_c7}/bin/libgcc_s_seh-1.dll;${_c7}/bin/libwinpthread-1.dll")
  if(NOT _got STREQUAL _want)
    message(FATAL_ERROR "case 6g mismatch:\n  got:  ${_got}\n  want: ${_want}")
  endif()

  # 6h. Relative -print-file-name= return is ignored (never leaked as a relative path)
  set(_c8 "${WORK}/case_relative")
  file(MAKE_DIRECTORY "${_c8}/bin")
  _write_fake_compiler("${_c8}/bin/fake-g++"
"case \"\$1\" in
  -print-file-name=libstdc++-6.dll) echo 'cmake/VehicleSilHelpers.cmake' ;;
  -print-file-name=*) echo \"\${1#-print-file-name=}\" ;;
  -print-sysroot) echo '' ;;
esac")
  _vehicle_sil_find_mingw_runtime_dlls("${_c8}/bin/fake-g++" "GNU" "" "" _got)
  if(NOT _got STREQUAL "")
    message(FATAL_ERROR "case 6h mismatch: relative -print-file-name path must be rejected, got ${_got}")
  endif()

  # 6i. Unknown compiler ID returns empty
  _vehicle_sil_find_mingw_runtime_dlls("${_c6}/bin/fake-clang++" "MSVC" "" "" _got)
  if(NOT _got STREQUAL "")
    message(FATAL_ERROR "case 6i mismatch: expected empty, got ${_got}")
  endif()

  # 6j. COMPILER_TARGET and SYSROOT are forwarded to both -print-file-name= and -print-sysroot probes
  set(_c10 "${WORK}/case_target_sysroot_probe")
  set(_c10_sys "${_c10}/custom sysroot")
  file(MAKE_DIRECTORY "${_c10}/bin" "${_c10}/target_dlls" "${_c10}/sysroot_from_probe/bin" "${_c10_sys}")
  file(WRITE "${_c10}/target_dlls/libc++.dll" "c-target")
  file(WRITE "${_c10}/sysroot_from_probe/bin/libunwind.dll" "u-probed-sysroot")
  file(WRITE "${_c10}/sysroot_from_probe/bin/libwinpthread-1.dll" "p-probed-sysroot")
  _write_fake_compiler("${_c10}/bin/fake-clang++"
"got_target=''
got_sysroot=''
probe=''
for a in \"\$@\"; do
  case \"\$a\" in
    --target=*) got_target=\"\${a#--target=}\" ;;
    --sysroot=*) got_sysroot=\"\${a#--sysroot=}\" ;;
    *) probe=\"\$a\" ;;
  esac
done
if [ \"\$got_target\" != 'x86_64-w64-windows-gnu' ] || [ \"\$got_sysroot\" != '${_c10_sys}' ]; then
  echo \"unexpected flags: target='\$got_target' sysroot='\$got_sysroot'\" >&2
  exit 2
fi
case \"\$probe\" in
  -print-sysroot) echo '${_c10}/sysroot_from_probe' ;;
  -print-file-name=libc++.dll) echo '${_c10}/target_dlls/libc++.dll' ;;
  -print-file-name=*) echo \"\${probe#-print-file-name=}\" ;;
esac")
  _vehicle_sil_find_mingw_runtime_dlls(
    "${_c10}/bin/fake-clang++" "Clang" "" "c++;mingw32" _got
    "x86_64-w64-windows-gnu"
    "${_c10_sys}")
  set(_want "${_c10}/target_dlls/libc++.dll;${_c10}/sysroot_from_probe/bin/libunwind.dll;${_c10}/sysroot_from_probe/bin/libwinpthread-1.dll")
  if(NOT _got STREQUAL _want)
    message(FATAL_ERROR "case 6j mismatch:\n  got:  ${_got}\n  want: ${_want}")
  endif()

  # 6k. Explicit SYSROOT adds <sysroot>/bin and <sysroot>/mingw/bin to fallback dirs (and GNU never passes --target= even when compiler_target is non-empty)
  set(_c11 "${WORK}/case_explicit_sysroot_fallback")
  set(_c11_sys "${_c11}/explicit sysroot")
  file(MAKE_DIRECTORY "${_c11}/compiler_bin" "${_c11_sys}/bin" "${_c11_sys}/mingw/bin")
  file(WRITE "${_c11_sys}/bin/libstdc++-6.dll" "s-sysroot")
  file(WRITE "${_c11_sys}/mingw/bin/libgcc_s_seh-1.dll" "g-mingw-bin")
  file(WRITE "${_c11_sys}/mingw/bin/libwinpthread-1.dll" "p-mingw-bin")
  file(WRITE "${_c11}/compiler_bin/libstdc++-6.dll" "s-wrong-compiler-bin")
  _write_fake_compiler("${_c11}/compiler_bin/fake-g++"
"got_sysroot=''
probe=''
for a in \"\$@\"; do
  case \"\$a\" in
    --target=*) echo 'unexpected --target flag passed to GNU g++' >&2; exit 3 ;;
    --sysroot=*) got_sysroot=\"\${a#--sysroot=}\" ;;
    *) probe=\"\$a\" ;;
  esac
done
if [ \"\$got_sysroot\" != '${_c11_sys}' ]; then
  echo \"missing --sysroot flag: got='\$got_sysroot'\" >&2
  exit 2
fi
case \"\$probe\" in
  -print-sysroot) echo '' ;;
  -print-file-name=*) echo \"\${probe#-print-file-name=}\" ;;
esac")
  _vehicle_sil_find_mingw_runtime_dlls(
    "${_c11}/compiler_bin/fake-g++" "GNU" "" "" _got
    "x86_64-w64-mingw32"
    "${_c11_sys}")
  set(_want "${_c11_sys}/bin/libstdc++-6.dll;${_c11_sys}/mingw/bin/libgcc_s_seh-1.dll;${_c11_sys}/mingw/bin/libwinpthread-1.dll")
  if(NOT _got STREQUAL _want)
    message(FATAL_ERROR "case 6k mismatch:\n  got:  ${_got}\n  want: ${_want}")
  endif()
endif()

# --- 7. Target-toolchain objdump resolution (_vehicle_sil_find_objdump_in_dirs) ---
include("${ROOT}/cmake/VehicleSilHelpers.cmake")
set(_od "${WORK}/objdump_cases")
file(MAKE_DIRECTORY "${_od}/tc1/bin" "${_od}/other/bin" "${_od}/tc2/bin" "${_od}/tc3/bin" "${_od}/sys3/bin")
file(WRITE "${_od}/tc1/bin/g++.exe" "")
file(WRITE "${_od}/tc1/bin/objdump.exe" "")
file(WRITE "${_od}/other/bin/objdump.exe" "")
# Prefer toolchain bin objdump over an ambient hint from another directory.
_vehicle_sil_find_objdump_in_dirs("${_od}/tc1/bin/g++.exe" "${_od}/other/bin/objdump.exe" "" _got_od)
if(NOT _got_od STREQUAL "${_od}/tc1/bin/objdump.exe")
  message(FATAL_ERROR "case 7a mismatch: expected toolchain objdump, got '${_got_od}'")
endif()
# Honor hint directly when it lives inside the toolchain directory.
_vehicle_sil_find_objdump_in_dirs("${_od}/tc1/bin/g++.exe" "${_od}/tc1/bin/objdump.exe" "" _got_od)
if(NOT _got_od STREQUAL "${_od}/tc1/bin/objdump.exe")
  message(FATAL_ERROR "case 7b mismatch: expected hinted toolchain objdump, got '${_got_od}'")
endif()
# Target-prefixed objdump (cross-compiler) takes precedence over plain objdump.
file(WRITE "${_od}/tc2/bin/x86_64-w64-mingw32-g++" "")
file(WRITE "${_od}/tc2/bin/x86_64-w64-mingw32-objdump" "")
file(WRITE "${_od}/tc2/bin/objdump" "")
_vehicle_sil_find_objdump_in_dirs("${_od}/tc2/bin/x86_64-w64-mingw32-g++" "" "" _got_od)
if(NOT _got_od STREQUAL "${_od}/tc2/bin/x86_64-w64-mingw32-objdump")
  message(FATAL_ERROR "case 7c mismatch: expected prefixed objdump, got '${_got_od}'")
endif()
# Sysroot bin fallback finds llvm-objdump when compiler bin has none.
file(WRITE "${_od}/tc3/bin/clang++.exe" "")
file(WRITE "${_od}/sys3/bin/llvm-objdump.exe" "")
_vehicle_sil_find_objdump_in_dirs("${_od}/tc3/bin/clang++.exe" "" "${_od}/sys3" _got_od)
if(NOT _got_od STREQUAL "${_od}/sys3/bin/llvm-objdump.exe")
  message(FATAL_ERROR "case 7d mismatch: expected sysroot llvm-objdump.exe, got '${_got_od}'")
endif()
# Missing objdump returns empty (never searches ambient PATH).
_vehicle_sil_find_objdump_in_dirs("${_od}/tc3/bin/clang++.exe" "" "" _got_od)
if(NOT _got_od STREQUAL "")
  message(FATAL_ERROR "case 7e mismatch: expected empty when objdump absent, got '${_got_od}'")
endif()

# --- 8. Transitive runtime DLL resolver (cmake/VehicleSilResolveRuntimeDeps.cmake) ---
set(_resolve_script "${ROOT}/cmake/VehicleSilResolveRuntimeDeps.cmake")

# 8a. Argument & missing-objdump validation (cross-platform)
execute_process(
  COMMAND "${CMAKE_COMMAND}" -P "${_resolve_script}"
  RESULT_VARIABLE _rc OUTPUT_VARIABLE _out ERROR_VARIABLE _err)
_normalize_ws(_msg "${_out}\n${_err}")
if(_rc EQUAL 0 OR NOT _msg MATCHES "is required")
  message(FATAL_ERROR "case 8a expected missing-arg error, got rc=${_rc}: ${_out}\n${_err}")
endif()

set(_r8 "${WORK}/resolve_deps")
file(MAKE_DIRECTORY "${_r8}/trusted" "${_r8}/empty_dir")
file(WRITE "${_r8}/trusted/seed.dll" "seed")
execute_process(
  COMMAND "${CMAKE_COMMAND}"
          -DCMAKE_GET_RUNTIME_DEPENDENCIES_PLATFORM=windows+pe
          -DCMAKE_GET_RUNTIME_DEPENDENCIES_TOOL=objdump
          "-DCMAKE_GET_RUNTIME_DEPENDENCIES_COMMAND=${_r8}/missing-objdump"
          "-DLIBRARIES=${_r8}/trusted/seed.dll"
          "-DDIRECTORIES=${_r8}/trusted"
          "-DOUT_FILE=${_r8}/out_missing.txt"
          -P "${_resolve_script}"
  RESULT_VARIABLE _rc OUTPUT_VARIABLE _out ERROR_VARIABLE _err)
_normalize_ws(_msg "${_out}\n${_err}")
if(_rc EQUAL 0 OR NOT _msg MATCHES "objdump tool not found")
  message(FATAL_ERROR "case 8b expected missing objdump error, got rc=${_rc}: ${_out}\n${_err}")
endif()

# 8c. Host-runnable end-to-end resolver tests on UNIX using a fake objdump script
if(UNIX)
  file(MAKE_DIRECTORY "${_r8}/trusted_hi" "${_r8}/trusted_lo" "${_r8}/decoy_path")
  file(WRITE "${_r8}/trusted_hi/seed.dll" "seed")
  file(WRITE "${_r8}/trusted_hi/mid.dll" "mid-hi")
  file(WRITE "${_r8}/trusted_hi/shared.dll" "shared-hi")
  file(WRITE "${_r8}/trusted_lo/shared.dll" "shared-lo")
  file(WRITE "${_r8}/trusted_lo/leaf.dll" "leaf-lo")
  file(WRITE "${_r8}/decoy_path/leaf.dll" "DECOY-LEAF")
  file(WRITE "${_r8}/decoy_path/mid.dll" "DECOY-MID")
  set(_fake_od "${_r8}/fake-objdump")
  file(WRITE "${_fake_od}"
"#!/bin/sh
f=\"\$2\"
base=\$(basename \"\$f\")
case \"\$base\" in
  seed.dll)
    echo '	DLL Name: mid.dll'
    echo '	DLL Name: shared.dll'
    echo '	DLL Name: api-ms-win-crt-runtime-l1-1-0.dll'
    ;;
  mid.dll)
    echo '	DLL Name: leaf.dll'
    ;;
  shared.dll|leaf.dll)
    ;;
  broken.dll)
    echo '	DLL Name: nonexistent_dep.dll'
    ;;
esac
")
  file(CHMOD "${_fake_od}" PERMISSIONS OWNER_READ OWNER_WRITE OWNER_EXECUTE)

  # Transitive resolution + conflict precedence (trusted_hi > trusted_lo) + poisoned PATH ignored + CMP0207 clean.
  execute_process(
    COMMAND "${CMAKE_COMMAND}" -E env "PATH=${_r8}/decoy_path:/usr/bin:/bin"
            "${CMAKE_COMMAND}"
            -DCMAKE_GET_RUNTIME_DEPENDENCIES_PLATFORM=windows+pe
            -DCMAKE_GET_RUNTIME_DEPENDENCIES_TOOL=objdump
            "-DCMAKE_GET_RUNTIME_DEPENDENCIES_COMMAND=${_fake_od}"
            "-DLIBRARIES=${_r8}/trusted_hi/seed.dll"
            "-DDIRECTORIES=${_r8}/trusted_hi;${_r8}/trusted_lo"
            "-DOUT_FILE=${_r8}/resolved_unix.txt"
            -P "${_resolve_script}"
    RESULT_VARIABLE _rc OUTPUT_VARIABLE _out ERROR_VARIABLE _err)
  if(NOT _rc EQUAL 0)
    message(FATAL_ERROR "case 8c unix resolve failed (${_rc}): ${_out}\n${_err}")
  endif()
  if("${_out}\n${_err}" MATCHES "CMP0207")
    message(FATAL_ERROR "case 8c emitted unexpected CMP0207 warning:\n${_out}\n${_err}")
  endif()
  file(STRINGS "${_r8}/resolved_unix.txt" _got_deps ENCODING UTF-8)
  set(_want_deps "${_r8}/trusted_hi/mid.dll;${_r8}/trusted_hi/shared.dll;${_r8}/trusted_lo/leaf.dll")
  list(SORT _want_deps)
  if(NOT _got_deps STREQUAL _want_deps)
    message(FATAL_ERROR "case 8c resolved deps mismatch:\n  got:  ${_got_deps}\n  want: ${_want_deps}")
  endif()

  # Unresolved dependency must fail loudly naming the missing DLL.
  file(WRITE "${_r8}/trusted_hi/broken.dll" "broken")
  execute_process(
    COMMAND "${CMAKE_COMMAND}" -E env "PATH=${_r8}/decoy_path:/usr/bin:/bin"
            "${CMAKE_COMMAND}"
            -DCMAKE_GET_RUNTIME_DEPENDENCIES_PLATFORM=windows+pe
            -DCMAKE_GET_RUNTIME_DEPENDENCIES_TOOL=objdump
            "-DCMAKE_GET_RUNTIME_DEPENDENCIES_COMMAND=${_fake_od}"
            "-DLIBRARIES=${_r8}/trusted_hi/broken.dll"
            "-DDIRECTORIES=${_r8}/trusted_hi"
            "-DOUT_FILE=${_r8}/resolved_broken.txt"
            -P "${_resolve_script}"
    RESULT_VARIABLE _rc OUTPUT_VARIABLE _out ERROR_VARIABLE _err)
  if(_rc EQUAL 0 OR NOT "${_out}\n${_err}" MATCHES "nonexistent_dep\\.dll")
    message(FATAL_ERROR "case 8d expected unresolved dep failure naming nonexistent_dep.dll, got rc=${_rc}: ${_out}\n${_err}")
  endif()
endif()

# 8e. Real Windows PE transitive dependency test under minimal & poisoned PATH with explicit objdump.
if(WIN32 AND DEFINED CXX_COMPILER AND NOT "${CXX_COMPILER}" STREQUAL "" AND EXISTS "${CXX_COMPILER}")
  _vehicle_sil_find_objdump_in_dirs("${CXX_COMPILER}" "${OBJ_DUMP}" "${SYSROOT}" _win_od)
  file(REAL_PATH "${CXX_COMPILER}" _win_cc_real)
  cmake_path(GET _win_cc_real PARENT_PATH _win_tc_bin)
  set(_win_seed "")
  foreach(_cand_seed IN ITEMS libstdc++-6.dll libc++.dll)
    if(EXISTS "${_win_tc_bin}/${_cand_seed}")
      set(_win_seed "${_win_tc_bin}/${_cand_seed}")
      break()
    endif()
  endforeach()
  if(NOT "${_win_od}" STREQUAL "" AND NOT "${_win_seed}" STREQUAL "")
    _vehicle_sil_minimal_windows_path(_win_min_path)
    # 8e-1. Minimal PATH + explicit objdump resolves real PE transitive deps cleanly with no CMP0207 warning.
    execute_process(
      COMMAND "${CMAKE_COMMAND}" -E env "PATH=${_win_min_path}"
              "${CMAKE_COMMAND}"
              -DCMAKE_GET_RUNTIME_DEPENDENCIES_PLATFORM=windows+pe
              -DCMAKE_GET_RUNTIME_DEPENDENCIES_TOOL=objdump
              "-DCMAKE_GET_RUNTIME_DEPENDENCIES_COMMAND=${_win_od}"
              "-DLIBRARIES=${_win_seed}"
              "-DDIRECTORIES=${_win_tc_bin}"
              "-DOUT_FILE=${_r8}/resolved_win_min.txt"
              -P "${_resolve_script}"
      RESULT_VARIABLE _rc OUTPUT_VARIABLE _out ERROR_VARIABLE _err)
    if(NOT _rc EQUAL 0)
      message(FATAL_ERROR "case 8e-1 Windows minimal-PATH resolve failed (${_rc}): ${_out}\n${_err}")
    endif()
    if("${_out}\n${_err}" MATCHES "CMP0207")
      message(FATAL_ERROR "case 8e-1 emitted unexpected CMP0207 warning:\n${_out}\n${_err}")
    endif()
    file(STRINGS "${_r8}/resolved_win_min.txt" _win_deps ENCODING UTF-8)
    if(NOT _win_deps)
      message(FATAL_ERROR "case 8e-1 expected at least one transitive dependency for ${_win_seed}")
    endif()
    string(TOLOWER "${_win_tc_bin}" _win_tc_bin_lo)
    foreach(_d IN LISTS _win_deps)
      cmake_path(GET _d PARENT_PATH _dp)
      string(TOLOWER "${_dp}" _dp_lo)
      if(NOT _dp_lo STREQUAL _win_tc_bin_lo)
        message(FATAL_ERROR "case 8e-1 resolved DLL outside trusted dir: ${_d} (expected ${_win_tc_bin})")
      endif()
    endforeach()

    # 8e-2. Poisoned PATH with bogus decoy DLLs prepended must never pollute resolution.
    file(MAKE_DIRECTORY "${_r8}/win_decoy")
    foreach(_d IN LISTS _win_deps)
      cmake_path(GET _d FILENAME _dn)
      file(WRITE "${_r8}/win_decoy/${_dn}" "DECOY-DLL")
    endforeach()
    file(TO_NATIVE_PATH "${_r8}/win_decoy" _win_decoy_nat)
    execute_process(
      COMMAND "${CMAKE_COMMAND}" -E env "PATH=${_win_decoy_nat};${_win_min_path}"
              "${CMAKE_COMMAND}"
              -DCMAKE_GET_RUNTIME_DEPENDENCIES_PLATFORM=windows+pe
              -DCMAKE_GET_RUNTIME_DEPENDENCIES_TOOL=objdump
              "-DCMAKE_GET_RUNTIME_DEPENDENCIES_COMMAND=${_win_od}"
              "-DLIBRARIES=${_win_seed}"
              "-DDIRECTORIES=${_win_tc_bin}"
              "-DOUT_FILE=${_r8}/resolved_win_poison.txt"
              -P "${_resolve_script}"
      RESULT_VARIABLE _rc OUTPUT_VARIABLE _out ERROR_VARIABLE _err)
    if(NOT _rc EQUAL 0)
      message(FATAL_ERROR "case 8e-2 Windows poisoned-PATH resolve failed (${_rc}): ${_out}\n${_err}")
    endif()
    file(STRINGS "${_r8}/resolved_win_poison.txt" _win_poison_deps ENCODING UTF-8)
    if(NOT _win_poison_deps STREQUAL _win_deps)
      message(FATAL_ERROR
        "case 8e-2 poisoned PATH changed resolved DLLs:\n  min:    ${_win_deps}\n  poison: ${_win_poison_deps}")
    endif()

    # 8e-3. Missing dependencies in trusted DIRECTORIES (from an isolated copy of the seed DLL) must fail loudly.
    file(MAKE_DIRECTORY "${_r8}/isolated_seed")
    cmake_path(GET _win_seed FILENAME _win_seed_name)
    file(COPY_FILE "${_win_seed}" "${_r8}/isolated_seed/${_win_seed_name}")
    execute_process(
      COMMAND "${CMAKE_COMMAND}" -E env "PATH=${_win_min_path}"
              "${CMAKE_COMMAND}"
              -DCMAKE_GET_RUNTIME_DEPENDENCIES_PLATFORM=windows+pe
              -DCMAKE_GET_RUNTIME_DEPENDENCIES_TOOL=objdump
              "-DCMAKE_GET_RUNTIME_DEPENDENCIES_COMMAND=${_win_od}"
              "-DLIBRARIES=${_r8}/isolated_seed/${_win_seed_name}"
              "-DDIRECTORIES=${_r8}/empty_dir"
              "-DOUT_FILE=${_r8}/resolved_win_fail.txt"
              -P "${_resolve_script}"
      RESULT_VARIABLE _rc OUTPUT_VARIABLE _out ERROR_VARIABLE _err)
    _normalize_ws(_msg "${_out}\n${_err}")
    if(_rc EQUAL 0 OR NOT _msg MATCHES "unresolved transitive runtime DLL")
      message(FATAL_ERROR "case 8e-3 expected unresolved DLL failure, got rc=${_rc}: ${_out}\n${_err}")
    endif()

    # 8e-4. Provenance guard rejects DLLs resolved outside trusted DIRECTORIES (e.g. seed dir omitted from DIRECTORIES).
    execute_process(
      COMMAND "${CMAKE_COMMAND}" -E env "PATH=${_win_min_path}"
              "${CMAKE_COMMAND}"
              -DCMAKE_GET_RUNTIME_DEPENDENCIES_PLATFORM=windows+pe
              -DCMAKE_GET_RUNTIME_DEPENDENCIES_TOOL=objdump
              "-DCMAKE_GET_RUNTIME_DEPENDENCIES_COMMAND=${_win_od}"
              "-DLIBRARIES=${_win_seed}"
              "-DDIRECTORIES=${_r8}/empty_dir"
              "-DOUT_FILE=${_r8}/resolved_win_untrusted.txt"
              -P "${_resolve_script}"
      RESULT_VARIABLE _rc OUTPUT_VARIABLE _out ERROR_VARIABLE _err)
    _normalize_ws(_msg "${_out}\n${_err}")
    if(_rc EQUAL 0 OR NOT _msg MATCHES "is outside trusted directories")
      message(FATAL_ERROR "case 8e-4 expected untrusted-directory provenance failure, got rc=${_rc}: ${_out}\n${_err}")
    endif()
  endif()
endif()

# --- 9. Target link-scoping helper (_vehicle_sil_target_links_target) and non-cached global property ---
set(_s9 "${WORK}/target_scope_proj")
file(MAKE_DIRECTORY "${_s9}/src" "${_s9}/build")
file(WRITE "${_s9}/src/CMakeLists.txt"
"cmake_minimum_required(VERSION 3.21)
project(target_scope_test LANGUAGES NONE)
include(\"${ROOT}/cmake/VehicleSilHelpers.cmake\")
set(SDK_TAG \"A\" CACHE STRING \"\")

add_library(vehicle_sil_grpcpp INTERFACE)
add_library(vehicle_sil::grpcpp ALIAS vehicle_sil_grpcpp)
set_property(GLOBAL PROPERTY _VEHICLE_SIL_GRPC_TRANSITIVE_DLLS \"/fake/\${SDK_TAG}/transitive.dll\")

add_library(proto_lib INTERFACE)
target_link_libraries(proto_lib INTERFACE vehicle_sil::grpcpp)

add_library(launch_lib INTERFACE)
target_link_libraries(launch_lib INTERFACE \$<LINK_ONLY:proto_lib>)
add_library(launch_lib::alias ALIAS launch_lib)

add_library(launcher_app INTERFACE)
target_link_libraries(launcher_app INTERFACE launch_lib::alias)

add_library(ecu_app INTERFACE)

_vehicle_sil_target_links_target(launcher_app vehicle_sil_grpcpp _launcher_uses_grpc)
_vehicle_sil_target_links_target(ecu_app vehicle_sil_grpcpp _ecu_uses_grpc)
if(NOT _launcher_uses_grpc)
  message(FATAL_ERROR \"expected launcher_app to transitively link vehicle_sil_grpcpp\")
endif()
if(_ecu_uses_grpc)
  message(FATAL_ERROR \"expected ecu_app NOT to link vehicle_sil_grpcpp\")
endif()

get_property(_cur_dlls GLOBAL PROPERTY _VEHICLE_SIL_GRPC_TRANSITIVE_DLLS)
if(NOT _cur_dlls STREQUAL \"/fake/\${SDK_TAG}/transitive.dll\")
  message(FATAL_ERROR \"unexpected global property value: \${_cur_dlls}\")
endif()

# Verify vehicle_sil_copy_runtime_dlls appends (never overwrites) LINK_DEPENDS only on gRPC-linking targets.
if(WIN32)
  set(VEHICLE_SIL_STATIC OFF)
  function(add_custom_command)
  endfunction()
  set_property(TARGET launcher_app PROPERTY LINK_DEPENDS \"/existing/dep.txt\")
  set_property(TARGET ecu_app PROPERTY LINK_DEPENDS \"/existing/ecu.txt\")
  vehicle_sil_copy_runtime_dlls(launcher_app)
  vehicle_sil_copy_runtime_dlls(ecu_app)
  get_target_property(_launcher_ld launcher_app LINK_DEPENDS)
  get_target_property(_ecu_ld ecu_app LINK_DEPENDS)
  if(NOT \"/existing/dep.txt\" IN_LIST _launcher_ld OR NOT \"/fake/\${SDK_TAG}/transitive.dll\" IN_LIST _launcher_ld)
    message(FATAL_ERROR \"expected launcher_app LINK_DEPENDS to keep existing entry and append transitive DLL, got: \${_launcher_ld}\")
  endif()
  if(NOT \"/existing/ecu.txt\" IN_LIST _ecu_ld OR \"/fake/\${SDK_TAG}/transitive.dll\" IN_LIST _ecu_ld)
    message(FATAL_ERROR \"expected ecu_app LINK_DEPENDS to keep existing entry without transitive gRPC DLL, got: \${_ecu_ld}\")
  endif()
endif()
")
execute_process(
  COMMAND "${CMAKE_COMMAND}" -S "${_s9}/src" -B "${_s9}/build" -DSDK_TAG=A
  RESULT_VARIABLE _rc OUTPUT_VARIABLE _out ERROR_VARIABLE _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "case 9a configure (SDK A) failed (${_rc}): ${_out}\n${_err}")
endif()
# Reconfigure in the same build directory with SDK B to prove no stale cached DLLs persist.
execute_process(
  COMMAND "${CMAKE_COMMAND}" -S "${_s9}/src" -B "${_s9}/build" -DSDK_TAG=B
  RESULT_VARIABLE _rc OUTPUT_VARIABLE _out ERROR_VARIABLE _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "case 9b reconfigure (SDK B) failed (${_rc}): ${_out}\n${_err}")
endif()
file(READ "${_s9}/build/CMakeCache.txt" _cache_txt)
if(_cache_txt MATCHES "_VEHICLE_SIL_GRPC_TRANSITIVE_DLLS")
  message(FATAL_ERROR "case 9c _VEHICLE_SIL_GRPC_TRANSITIVE_DLLS must not be persisted in CMakeCache.txt")
endif()

file(REMOVE_RECURSE "${WORK}")
