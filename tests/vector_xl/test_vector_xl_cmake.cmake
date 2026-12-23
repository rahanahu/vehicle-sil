# SPDX-License-Identifier: MIT
# Regression tests for cmake/VehicleSilVectorXL.cmake (Vector XL SDK discovery, priority,
# natural version ordering, same-SDK resolution, reconfigure cache hygiene, and DLL staging).
# Uses only synthetic directories/files (zero real Vector SDK files) and runs on every platform.
# Must remain compatible with CMake 3.21.

if(NOT DEFINED MODULE)
  get_filename_component(_repo "${CMAKE_CURRENT_LIST_DIR}/../.." ABSOLUTE)
  set(MODULE "${_repo}/cmake/VehicleSilVectorXL.cmake")
endif()

if(NOT DEFINED WORK_DIR OR "${WORK_DIR}" STREQUAL "")
  set(WORK_DIR "${CMAKE_CURRENT_BINARY_DIR}/vector_xl_cmake_discovery_test")
endif()
cmake_path(SET WORK_DIR NORMALIZE "${WORK_DIR}")

file(REMOVE_RECURSE "${WORK_DIR}")
file(MAKE_DIRECTORY "${WORK_DIR}")

# Minimal synthetic project (LANGUAGES NONE: no compiler required, exercises real CMakeCache.txt).
set(_src_dir "${WORK_DIR}/src")
file(MAKE_DIRECTORY "${_src_dir}")
file(WRITE "${_src_dir}/CMakeLists.txt" [=[
cmake_minimum_required(VERSION 3.21)
project(vehicle_sil_vector_xl_discovery_test LANGUAGES NONE)
if(DEFINED TEST_PTR_SIZE)
  set(CMAKE_SIZEOF_VOID_P "${TEST_PTR_SIZE}")
elseif(NOT DEFINED CMAKE_SIZEOF_VOID_P)
  set(CMAKE_SIZEOF_VOID_P 8)
endif()
include("${TEST_VECTOR_XL_MODULE}")
vehicle_sil_find_vector_xl(_vxl_found)
message(STATUS "TEST_RESULT:FOUND=${_vxl_found}")
message(STATUS "TEST_RESULT:DIR=${VEHICLE_SIL_VECTOR_XL_DIR}")
message(STATUS "TEST_RESULT:INC=${VEHICLE_SIL_VXLAPI_INCLUDE_DIR}")
message(STATUS "TEST_RESULT:LIB=${VEHICLE_SIL_VXLAPI_LIBRARY}")
message(STATUS "TEST_RESULT:DLL=${VEHICLE_SIL_VXLAPI_DLL}")
]=])

function(_make_file path content)
  get_filename_component(_parent "${path}" DIRECTORY)
  file(MAKE_DIRECTORY "${_parent}")
  file(WRITE "${path}" "${content}")
endfunction()

function(_make_sdk root)
  cmake_parse_arguments(ARG "NO_HEADER;NO_LIB;NO_DLL;SPLIT_LAYOUT;ARCH32" "DLL_CONTENT" "" ${ARGN})
  file(MAKE_DIRECTORY "${root}")
  if(ARG_ARCH32)
    set(_lib_name vxlapi)
  else()
    set(_lib_name vxlapi64)
  endif()
  if(ARG_SPLIT_LAYOUT)
    set(_inc_sub "include")
    set(_lib_sub "lib")
    set(_dll_sub "bin")
  else()
    set(_inc_sub "bin")
    set(_lib_sub "bin")
    set(_dll_sub "bin")
  endif()
  if(NOT ARG_NO_HEADER)
    _make_file("${root}/${_inc_sub}/vxlapi.h" "// synthetic header\n")
  endif()
  if(NOT ARG_NO_LIB)
    _make_file("${root}/${_lib_sub}/${_lib_name}.lib" "synthetic lib\n")
  endif()
  if(NOT ARG_NO_DLL)
    if(DEFINED ARG_DLL_CONTENT)
      set(_dll_content "${ARG_DLL_CONTENT}")
    else()
      set(_dll_content "synthetic dll\n")
    endif()
    _make_file("${root}/${_dll_sub}/${_lib_name}.dll" "${_dll_content}")
  endif()
endfunction()

function(_run_configure build_dir)
  cmake_parse_arguments(
    ARG ""
    "SRC_DIR;ENV_DIR;ENV_PUBLIC;ENV_PREFIX;ENV_PATH_EXTRA;PTR_SIZE;OUT_RC;OUT_STDOUT;OUT_STDERR"
    "ARGS"
    ${ARGN})

  if(DEFINED ARG_SRC_DIR AND NOT "${ARG_SRC_DIR}" STREQUAL "")
    set(_cfg_src "${ARG_SRC_DIR}")
  else()
    set(_cfg_src "${_src_dir}")
  endif()

  set(_cmd "${CMAKE_COMMAND}" -S "${_cfg_src}" -B "${build_dir}"
           "-DTEST_VECTOR_XL_MODULE=${MODULE}")
  if(DEFINED GENERATOR AND NOT "${GENERATOR}" STREQUAL "")
    list(APPEND _cmd -G "${GENERATOR}")
  endif()
  if(DEFINED MAKE_PROGRAM AND NOT "${MAKE_PROGRAM}" STREQUAL "")
    list(APPEND _cmd "-DCMAKE_MAKE_PROGRAM=${MAKE_PROGRAM}")
  endif()
  if(DEFINED ARG_PTR_SIZE AND NOT "${ARG_PTR_SIZE}" STREQUAL "")
    list(APPEND _cmd "-DTEST_PTR_SIZE=${ARG_PTR_SIZE}")
  else()
    list(APPEND _cmd "-DTEST_PTR_SIZE=8")
  endif()
  list(APPEND _cmd ${ARG_ARGS})

  set(_saved_dir "$ENV{VEHICLE_SIL_VECTOR_XL_DIR}")
  set(_saved_public "$ENV{PUBLIC}")
  set(_saved_prefix "$ENV{CMAKE_PREFIX_PATH}")
  set(_saved_path "$ENV{PATH}")

  if(DEFINED ARG_ENV_DIR)
    set(ENV{VEHICLE_SIL_VECTOR_XL_DIR} "${ARG_ENV_DIR}")
  else()
    set(ENV{VEHICLE_SIL_VECTOR_XL_DIR} "")
  endif()
  if(DEFINED ARG_ENV_PUBLIC)
    set(ENV{PUBLIC} "${ARG_ENV_PUBLIC}")
  else()
    set(ENV{PUBLIC} "${_empty_public}")
  endif()
  if(DEFINED ARG_ENV_PREFIX)
    set(ENV{CMAKE_PREFIX_PATH} "${ARG_ENV_PREFIX}")
  else()
    set(ENV{CMAKE_PREFIX_PATH} "")
  endif()
  if(DEFINED ARG_ENV_PATH_EXTRA AND NOT "${ARG_ENV_PATH_EXTRA}" STREQUAL "")
    if(CMAKE_HOST_WIN32)
      set(ENV{PATH} "${ARG_ENV_PATH_EXTRA};${_saved_path}")
    else()
      set(ENV{PATH} "${ARG_ENV_PATH_EXTRA}:${_saved_path}")
    endif()
  endif()

  execute_process(
    COMMAND ${_cmd}
    RESULT_VARIABLE _rc
    OUTPUT_VARIABLE _out
    ERROR_VARIABLE _err)

  set(ENV{VEHICLE_SIL_VECTOR_XL_DIR} "${_saved_dir}")
  set(ENV{PUBLIC} "${_saved_public}")
  set(ENV{CMAKE_PREFIX_PATH} "${_saved_prefix}")
  set(ENV{PATH} "${_saved_path}")

  set(${ARG_OUT_RC} "${_rc}" PARENT_SCOPE)
  set(${ARG_OUT_STDOUT} "${_out}" PARENT_SCOPE)
  set(${ARG_OUT_STDERR} "${_err}" PARENT_SCOPE)
endfunction()

function(_expect_result case_name out key expected)
  set(_needle "TEST_RESULT:${key}=${expected}")
  string(FIND "${out}" "${_needle}\n" _pos)
  if(_pos EQUAL -1)
    string(FIND "${out}" "${_needle}\r\n" _pos)
  endif()
  if(_pos EQUAL -1)
    message(FATAL_ERROR "[${case_name}] expected '${_needle}' in output:\n${out}")
  endif()
endfunction()

function(_expect_contains case_name text pattern)
  string(REGEX REPLACE "[ \t\r\n]+" " " _norm "${text}")
  if(NOT _norm MATCHES "${pattern}")
    message(FATAL_ERROR "[${case_name}] expected pattern '${pattern}' in:\n${text}")
  endif()
endfunction()

function(_expect_cache_absent case_name build_dir var_name)
  file(READ "${build_dir}/CMakeCache.txt" _cache)
  if(_cache MATCHES "(^|\n)${var_name}:")
    message(FATAL_ERROR "[${case_name}] expected '${var_name}' to be absent from CMakeCache.txt")
  endif()
endfunction()

function(_expect_cache_value case_name build_dir var_name expected)
  file(READ "${build_dir}/CMakeCache.txt" _cache)
  if(NOT _cache MATCHES "(^|\n)${var_name}:[A-Z]+=${expected}(\r?\n|$)")
    message(FATAL_ERROR "[${case_name}] expected '${var_name}:...=${expected}' in CMakeCache.txt")
  endif()
endfunction()

set(_empty_public "${WORK_DIR}/empty_public")
file(MAKE_DIRECTORY "${_empty_public}")

# Decoy directory placed on PATH containing vxlapi64.dll (simulates System32\vxlapi64.dll).
set(_path_decoy "${WORK_DIR}/path_decoy")
_make_file("${_path_decoy}/vxlapi64.dll" "decoy dll on PATH\n")

set(_sdk_a "${WORK_DIR}/sdks/SDK A")
set(_sdk_b "${WORK_DIR}/sdks/SDK B")
set(_sdk_no_dll "${WORK_DIR}/sdks/SDK No DLL")
set(_sdk_split "${WORK_DIR}/sdks/SDK Split")
set(_sdk_32 "${WORK_DIR}/sdks/SDK 32")
_make_sdk("${_sdk_a}")
_make_sdk("${_sdk_b}")
_make_sdk("${_sdk_no_dll}" NO_DLL)
_make_sdk("${_sdk_split}" SPLIT_LAYOUT)
_make_sdk("${_sdk_32}" ARCH32)

# ---------------------------------------------------------------------------
# 1. SDK not installed: REQUIRE=OFF succeeds cleanly (no PATH/System32 DLL leak);
#    REQUIRE=ON fails with FATAL_ERROR.
# ---------------------------------------------------------------------------
set(_b1 "${WORK_DIR}/b_not_installed_off")
_run_configure("${_b1}" ENV_PUBLIC "${_empty_public}" ENV_PATH_EXTRA "${_path_decoy}"
  ARGS -DVEHICLE_SIL_REQUIRE_VECTOR_XL=OFF
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[not_installed_off] configure failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_expect_result("not_installed_off" "${_out}" FOUND "FALSE")
_expect_result("not_installed_off" "${_out}" DIR "")
_expect_result("not_installed_off" "${_out}" INC "")
_expect_result("not_installed_off" "${_out}" LIB "")
_expect_result("not_installed_off" "${_out}" DLL "")
_expect_contains("not_installed_off" "${_out}" "Vector XL Driver Library not found")
_expect_contains("not_installed_off" "${_out}" "VEHICLE_SIL_VECTOR_XL_DIR")
_expect_cache_absent("not_installed_off" "${_b1}" "VEHICLE_SIL_VXLAPI_INCLUDE_DIR")
_expect_cache_absent("not_installed_off" "${_b1}" "VEHICLE_SIL_VXLAPI_LIBRARY")
_expect_cache_absent("not_installed_off" "${_b1}" "VEHICLE_SIL_VXLAPI_DLL")

set(_b1_req "${WORK_DIR}/b_not_installed_on")
_run_configure("${_b1_req}" ENV_PUBLIC "${_empty_public}"
  ARGS -DVEHICLE_SIL_REQUIRE_VECTOR_XL=ON
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(_rc EQUAL 0)
  message(FATAL_ERROR "[not_installed_on] expected configure failure when REQUIRE=ON\nout=${_out}")
endif()
_expect_contains("not_installed_on" "${_err}" "Vector XL Driver Library not found")

# ---------------------------------------------------------------------------
# 2. Setting ENV{VEHICLE_SIL_VECTOR_XL_DIR} on reconfigure after initial unconfigured run
#    must NOT be hidden by stale empty cache, and must NOT persist into VEHICLE_SIL_VECTOR_XL_DIR.
# ---------------------------------------------------------------------------
_run_configure("${_b1}" ENV_PUBLIC "${_empty_public}" ENV_DIR "${_sdk_a}"
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[reconf_set_env] configure failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_expect_result("reconf_set_env" "${_out}" FOUND "TRUE")
_expect_result("reconf_set_env" "${_out}" DIR "")
_expect_result("reconf_set_env" "${_out}" INC "${_sdk_a}/bin")
_expect_result("reconf_set_env" "${_out}" LIB "${_sdk_a}/bin/vxlapi64.lib")
_expect_result("reconf_set_env" "${_out}" DLL "${_sdk_a}/bin/vxlapi64.dll")
_expect_cache_value("reconf_set_env" "${_b1}" "VEHICLE_SIL_VECTOR_XL_DIR" "")

# Unsetting the env var on a subsequent reconfigure clears derived results cleanly.
_run_configure("${_b1}" ENV_PUBLIC "${_empty_public}" ENV_DIR ""
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[reconf_unset_env] configure failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_expect_result("reconf_unset_env" "${_out}" FOUND "FALSE")
_expect_result("reconf_unset_env" "${_out}" INC "")
_expect_result("reconf_unset_env" "${_out}" LIB "")
_expect_result("reconf_unset_env" "${_out}" DLL "")
_expect_cache_absent("reconf_unset_env" "${_b1}" "VEHICLE_SIL_VXLAPI_DLL")

# ---------------------------------------------------------------------------
# 3. Multiple versions, paths with spaces, natural descending ordering (10 > 9.5 > 2;
#    26.30.16.0 > 26.30.2.0), ignoring non-directory glob matches.
# ---------------------------------------------------------------------------
set(_pub_multi "${WORK_DIR}/public with spaces")
set(_v2 "${_pub_multi}/Documents/Vector/XL Driver Library 2")
set(_v95 "${_pub_multi}/Documents/Vector/XL Driver Library 9.5")
set(_v10 "${_pub_multi}/Documents/Vector/XL Driver Library 10")
_make_sdk("${_v2}")
_make_sdk("${_v95}")
_make_sdk("${_v10}")
_make_file("${_pub_multi}/Documents/Vector/XL Driver Library 999.txt" "not a dir\n")

set(_b_multi "${WORK_DIR}/b_multi_natural")
_run_configure("${_b_multi}" ENV_PUBLIC "${_pub_multi}"
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[multi_natural] configure failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_expect_result("multi_natural" "${_out}" FOUND "TRUE")
_expect_result("multi_natural" "${_out}" DIR "")
_expect_result("multi_natural" "${_out}" INC "${_v10}/bin")
_expect_result("multi_natural" "${_out}" LIB "${_v10}/bin/vxlapi64.lib")
_expect_result("multi_natural" "${_out}" DLL "${_v10}/bin/vxlapi64.dll")

set(_pub_semver "${WORK_DIR}/public_semver")
set(_v26_2 "${_pub_semver}/Documents/Vector/XL Driver Library 26.30.2.0")
set(_v26_16 "${_pub_semver}/Documents/Vector/XL Driver Library 26.30.16.0")
_make_sdk("${_v26_2}")
_make_sdk("${_v26_16}")

set(_b_semver "${WORK_DIR}/b_semver_natural")
_run_configure("${_b_semver}" ENV_PUBLIC "${_pub_semver}"
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[semver_natural] configure failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_expect_result("semver_natural" "${_out}" FOUND "TRUE")
_expect_result("semver_natural" "${_out}" LIB "${_v26_16}/bin/vxlapi64.lib")

# ---------------------------------------------------------------------------
# 4. Incomplete candidates (header in one dir, LIB+DLL in another) are NEVER mixed;
#    first complete candidate in descending order is chosen with DLL strictly from that SDK.
# ---------------------------------------------------------------------------
set(_pub_incomp "${WORK_DIR}/public_incomplete")
_make_sdk("${_pub_incomp}/Documents/Vector/XL Driver Library 10" NO_LIB NO_DLL)
_make_sdk("${_pub_incomp}/Documents/Vector/XL Driver Library 9" NO_HEADER)

set(_b_incomp "${WORK_DIR}/b_incomplete")
_run_configure("${_b_incomp}" ENV_PUBLIC "${_pub_incomp}" ENV_PATH_EXTRA "${_path_decoy}"
  ARGS -DVEHICLE_SIL_REQUIRE_VECTOR_XL=OFF
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[incomplete_only] configure failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_expect_result("incomplete_only" "${_out}" FOUND "FALSE")
_expect_result("incomplete_only" "${_out}" DLL "")
_expect_contains("incomplete_only" "${_out}" "2 incomplete candidate")

# Adding a complete older candidate (without DLL) selects it and does NOT borrow v9's or PATH's DLL.
set(_v2_nodll "${_pub_incomp}/Documents/Vector/XL Driver Library 2")
_make_sdk("${_v2_nodll}" NO_DLL)
_run_configure("${_b_incomp}" ENV_PUBLIC "${_pub_incomp}" ENV_PATH_EXTRA "${_path_decoy}"
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[incomplete_fallback_complete] configure failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_expect_result("incomplete_fallback_complete" "${_out}" FOUND "TRUE")
_expect_result("incomplete_fallback_complete" "${_out}" INC "${_v2_nodll}/bin")
_expect_result("incomplete_fallback_complete" "${_out}" LIB "${_v2_nodll}/bin/vxlapi64.lib")
_expect_result("incomplete_fallback_complete" "${_out}" DLL "")
_expect_cache_absent("incomplete_fallback_complete" "${_b_incomp}" "VEHICLE_SIL_VXLAPI_DLL")

# ---------------------------------------------------------------------------
# 5. Invalid explicit -DVEHICLE_SIL_VECTOR_XL_DIR and invalid ENV{VEHICLE_SIL_VECTOR_XL_DIR}
#    MUST fail configure even with REQUIRE=OFF and valid fallback SDKs present.
# ---------------------------------------------------------------------------
set(_bad_missing_dir "${WORK_DIR}/does not exist")
set(_bad_no_hdr "${WORK_DIR}/sdks/Bad No Header")
set(_bad_no_lib "${WORK_DIR}/sdks/Bad No Lib")
_make_sdk("${_bad_no_hdr}" NO_HEADER)
_make_sdk("${_bad_no_lib}" NO_LIB)

set(_b_bad1 "${WORK_DIR}/b_invalid_dir")
_run_configure("${_b_bad1}" ENV_PUBLIC "${_pub_multi}" ENV_DIR "${_sdk_a}"
  ARGS "-DVEHICLE_SIL_VECTOR_XL_DIR=${_bad_missing_dir}" -DVEHICLE_SIL_REQUIRE_VECTOR_XL=OFF
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(_rc EQUAL 0)
  message(FATAL_ERROR "[invalid_missing_dir] expected failure\nout=${_out}")
endif()
_expect_contains("invalid_missing_dir" "${_err}" "does not exist")
_expect_contains("invalid_missing_dir" "${_err}" "VEHICLE_SIL_VECTOR_XL_DIR")

set(_b_bad2 "${WORK_DIR}/b_invalid_no_hdr")
_run_configure("${_b_bad2}" ENV_PUBLIC "${_pub_multi}"
  ARGS "-DVEHICLE_SIL_VECTOR_XL_DIR=${_bad_no_hdr}" -DVEHICLE_SIL_REQUIRE_VECTOR_XL=OFF
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(_rc EQUAL 0)
  message(FATAL_ERROR "[invalid_no_hdr] expected failure\nout=${_out}")
endif()
_expect_contains("invalid_no_hdr" "${_err}" "vxlapi\\.h")

set(_b_bad3 "${WORK_DIR}/b_invalid_no_lib")
_run_configure("${_b_bad3}" ENV_PUBLIC "${_pub_multi}"
  ARGS "-DVEHICLE_SIL_VECTOR_XL_DIR=${_bad_no_lib}" -DVEHICLE_SIL_REQUIRE_VECTOR_XL=OFF
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(_rc EQUAL 0)
  message(FATAL_ERROR "[invalid_no_lib] expected failure\nout=${_out}")
endif()
_expect_contains("invalid_no_lib" "${_err}" "vxlapi64\\.lib")

set(_b_bad_env "${WORK_DIR}/b_invalid_env")
_run_configure("${_b_bad_env}" ENV_PUBLIC "${_pub_multi}" ENV_DIR "${_bad_no_lib}"
  ARGS -DVEHICLE_SIL_REQUIRE_VECTOR_XL=OFF
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(_rc EQUAL 0)
  message(FATAL_ERROR "[invalid_env] expected failure\nout=${_out}")
endif()
_expect_contains("invalid_env" "${_err}" "environment variable VEHICLE_SIL_VECTOR_XL_DIR")
_expect_contains("invalid_env" "${_err}" "vxlapi64\\.lib")

# ---------------------------------------------------------------------------
# 6. Same-build-dir reconfigure: SDK A -> SDK B -> SDK without DLL -> bin/ dir ->
#    split include/lib/bin -> invalid -> cleared back to auto-detect (zero stale mixing).
# ---------------------------------------------------------------------------
set(_b_switch "${WORK_DIR}/b_switch")
_run_configure("${_b_switch}" ENV_PUBLIC "${_pub_multi}" ENV_PATH_EXTRA "${_path_decoy}"
  ARGS "-DVEHICLE_SIL_VECTOR_XL_DIR=${_sdk_a}"
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[switch_a] configure failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_expect_result("switch_a" "${_out}" FOUND "TRUE")
_expect_result("switch_a" "${_out}" INC "${_sdk_a}/bin")
_expect_result("switch_a" "${_out}" LIB "${_sdk_a}/bin/vxlapi64.lib")
_expect_result("switch_a" "${_out}" DLL "${_sdk_a}/bin/vxlapi64.dll")

_run_configure("${_b_switch}" ENV_PUBLIC "${_pub_multi}" ENV_PATH_EXTRA "${_path_decoy}"
  ARGS "-DVEHICLE_SIL_VECTOR_XL_DIR=${_sdk_b}"
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[switch_b] configure failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_expect_result("switch_b" "${_out}" FOUND "TRUE")
_expect_result("switch_b" "${_out}" INC "${_sdk_b}/bin")
_expect_result("switch_b" "${_out}" LIB "${_sdk_b}/bin/vxlapi64.lib")
_expect_result("switch_b" "${_out}" DLL "${_sdk_b}/bin/vxlapi64.dll")

# Switching to an SDK without a DLL MUST clear VEHICLE_SIL_VXLAPI_DLL (never keep SDK B or PATH decoy).
_run_configure("${_b_switch}" ENV_PUBLIC "${_pub_multi}" ENV_PATH_EXTRA "${_path_decoy}"
  ARGS "-DVEHICLE_SIL_VECTOR_XL_DIR=${_sdk_no_dll}"
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[switch_no_dll] configure failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_expect_result("switch_no_dll" "${_out}" FOUND "TRUE")
_expect_result("switch_no_dll" "${_out}" INC "${_sdk_no_dll}/bin")
_expect_result("switch_no_dll" "${_out}" LIB "${_sdk_no_dll}/bin/vxlapi64.lib")
_expect_result("switch_no_dll" "${_out}" DLL "")
_expect_cache_absent("switch_no_dll" "${_b_switch}" "VEHICLE_SIL_VXLAPI_DLL")

# Direct bin/ directory specification and split include/lib/bin layout both work.
_run_configure("${_b_switch}" ENV_PUBLIC "${_pub_multi}"
  ARGS "-DVEHICLE_SIL_VECTOR_XL_DIR=${_sdk_a}/bin"
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[switch_bin_dir] configure failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_expect_result("switch_bin_dir" "${_out}" INC "${_sdk_a}/bin")
_expect_result("switch_bin_dir" "${_out}" LIB "${_sdk_a}/bin/vxlapi64.lib")
_expect_result("switch_bin_dir" "${_out}" DLL "${_sdk_a}/bin/vxlapi64.dll")

_run_configure("${_b_switch}" ENV_PUBLIC "${_pub_multi}"
  ARGS "-DVEHICLE_SIL_VECTOR_XL_DIR=${_sdk_split}"
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[switch_split] configure failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_expect_result("switch_split" "${_out}" INC "${_sdk_split}/include")
_expect_result("switch_split" "${_out}" LIB "${_sdk_split}/lib/vxlapi64.lib")
_expect_result("switch_split" "${_out}" DLL "${_sdk_split}/bin/vxlapi64.dll")

# Switching from a valid cached build to an invalid explicit dir MUST fail (no stale cache reuse).
_run_configure("${_b_switch}" ENV_PUBLIC "${_pub_multi}"
  ARGS "-DVEHICLE_SIL_VECTOR_XL_DIR=${_bad_missing_dir}" -DVEHICLE_SIL_REQUIRE_VECTOR_XL=OFF
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(_rc EQUAL 0)
  message(FATAL_ERROR "[switch_to_invalid] expected failure\nout=${_out}")
endif()

# Clearing explicit dir with -DVEHICLE_SIL_VECTOR_XL_DIR= restores auto-discovery.
_run_configure("${_b_switch}" ENV_PUBLIC "${_pub_multi}"
  ARGS "-DVEHICLE_SIL_VECTOR_XL_DIR="
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[switch_clear] configure failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_expect_result("switch_clear" "${_out}" FOUND "TRUE")
_expect_result("switch_clear" "${_out}" DIR "")
_expect_result("switch_clear" "${_out}" LIB "${_v10}/bin/vxlapi64.lib")

# ---------------------------------------------------------------------------
# 7. Existing CMAKE_PREFIX_PATH search path preserved, and 32-bit selects vxlapi.lib.
# ---------------------------------------------------------------------------
set(_b_prefix "${WORK_DIR}/b_prefix")
_run_configure("${_b_prefix}" ENV_PUBLIC "${_pub_multi}"
  ARGS "-DCMAKE_PREFIX_PATH=${_sdk_split}"
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[prefix_path] configure failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_expect_result("prefix_path" "${_out}" FOUND "TRUE")
_expect_result("prefix_path" "${_out}" INC "${_sdk_split}/include")
_expect_result("prefix_path" "${_out}" LIB "${_sdk_split}/lib/vxlapi64.lib")
_expect_result("prefix_path" "${_out}" DLL "${_sdk_split}/bin/vxlapi64.dll")

set(_b_32 "${WORK_DIR}/b_arch32")
_run_configure("${_b_32}" ENV_PUBLIC "${_pub_multi}" PTR_SIZE 4
  ARGS "-DVEHICLE_SIL_VECTOR_XL_DIR=${_sdk_32}"
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[arch32] configure failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_expect_result("arch32" "${_out}" FOUND "TRUE")
_expect_result("arch32" "${_out}" LIB "${_sdk_32}/bin/vxlapi.lib")
_expect_result("arch32" "${_out}" DLL "${_sdk_32}/bin/vxlapi.dll")

# 32-bit target rejects a 64-bit-only SDK.
set(_b_32_mismatch "${WORK_DIR}/b_arch32_mismatch")
_run_configure("${_b_32_mismatch}" ENV_PUBLIC "${_empty_public}" PTR_SIZE 4
  ARGS "-DVEHICLE_SIL_VECTOR_XL_DIR=${_sdk_a}" -DVEHICLE_SIL_REQUIRE_VECTOR_XL=OFF
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(_rc EQUAL 0)
  message(FATAL_ERROR "[arch32_mismatch] expected failure\nout=${_out}")
endif()
_expect_contains("arch32_mismatch" "${_err}" "vxlapi\\.lib")

# ---------------------------------------------------------------------------
# 8. Priority order (-D > ENV > CMAKE_PREFIX_PATH > %PUBLIC%), trailing slash,
#    dirty legacy cache healing, and unrelated cache preservation.
# ---------------------------------------------------------------------------
set(_b_prio "${WORK_DIR}/b_priority")
_run_configure("${_b_prio}" ENV_PUBLIC "${_pub_multi}" ENV_DIR "${_sdk_b}"
  ARGS "-DVEHICLE_SIL_VECTOR_XL_DIR=${_sdk_a}/" "-DCMAKE_PREFIX_PATH=${_sdk_split}" "-DTEST_UNRELATED_VAR:STRING=keep_me"
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[prio_explicit] configure failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_expect_result("prio_explicit" "${_out}" INC "${_sdk_a}/bin")
_expect_result("prio_explicit" "${_out}" LIB "${_sdk_a}/bin/vxlapi64.lib")
_expect_result("prio_explicit" "${_out}" DLL "${_sdk_a}/bin/vxlapi64.dll")
_expect_cache_value("prio_explicit" "${_b_prio}" "TEST_UNRELATED_VAR" "keep_me")

# Simulate a dirty legacy cache with a leaked System32 DLL and stale include/lib, then reconfigure
# with no explicit dir and empty PUBLIC -> heals derived cache while preserving unrelated vars.
file(APPEND "${_b_prio}/CMakeCache.txt" "\nVEHICLE_SIL_VXLAPI_DLL:FILEPATH=C:/Windows/System32/vxlapi64.dll\n")
_run_configure("${_b_prio}" ENV_PUBLIC "${_empty_public}" ENV_PATH_EXTRA "${_path_decoy}"
  ARGS "-DVEHICLE_SIL_VECTOR_XL_DIR=" "-DCMAKE_PREFIX_PATH="
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[heal_dirty_cache] configure failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_expect_result("heal_dirty_cache" "${_out}" FOUND "FALSE")
_expect_result("heal_dirty_cache" "${_out}" DLL "")
_expect_cache_absent("heal_dirty_cache" "${_b_prio}" "VEHICLE_SIL_VXLAPI_INCLUDE_DIR")
_expect_cache_absent("heal_dirty_cache" "${_b_prio}" "VEHICLE_SIL_VXLAPI_LIBRARY")
_expect_cache_absent("heal_dirty_cache" "${_b_prio}" "VEHICLE_SIL_VXLAPI_DLL")
_expect_cache_value("heal_dirty_cache" "${_b_prio}" "TEST_UNRELATED_VAR" "keep_me")

# ENV overrides CMAKE_PREFIX_PATH and %PUBLIC% when -D is empty.
_run_configure("${_b_prio}" ENV_PUBLIC "${_pub_multi}" ENV_DIR "${_sdk_b}"
  ARGS "-DCMAKE_PREFIX_PATH=${_sdk_split}"
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[prio_env] configure failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_expect_result("prio_env" "${_out}" LIB "${_sdk_b}/bin/vxlapi64.lib")
_expect_cache_value("prio_env" "${_b_prio}" "VEHICLE_SIL_VECTOR_XL_DIR" "")

if(CMAKE_HOST_WIN32)
  string(REPLACE "/" "\\" _sdk_a_win "${_sdk_a}")
  set(_b_win_bs "${WORK_DIR}/b_win_backslashes")
  _run_configure("${_b_win_bs}" ENV_PUBLIC "${_empty_public}" ENV_DIR "${_sdk_a_win}"
    OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
  if(NOT _rc EQUAL 0)
    message(FATAL_ERROR "[win_backslashes] configure failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
  endif()
  _expect_result("win_backslashes" "${_out}" FOUND "TRUE")
  _expect_result("win_backslashes" "${_out}" LIB "${_sdk_a}/bin/vxlapi64.lib")
endif()

# ---------------------------------------------------------------------------
# 9. Build-step DLL staging (runs on Linux and Windows with LANGUAGES NONE):
#    SDK A -> no-op -> DLL-only update -> SDK B -> no-DLL SDK C -> SDK A,
#    plus user-modified / user-placed DLL protection and unrelated DLL protection.
# ---------------------------------------------------------------------------
function(_run_build build_dir target out_rc out_stdout out_stderr)
  execute_process(
    COMMAND "${CMAKE_COMMAND}" --build "${build_dir}" --target "${target}" --config Release
    RESULT_VARIABLE _rc
    OUTPUT_VARIABLE _out
    ERROR_VARIABLE _err)
  set(${out_rc} "${_rc}" PARENT_SCOPE)
  set(${out_stdout} "${_out}" PARENT_SCOPE)
  set(${out_stderr} "${_err}" PARENT_SCOPE)
endfunction()

function(_expect_file_content case_name path expected)
  if(NOT EXISTS "${path}")
    message(FATAL_ERROR "[${case_name}] expected file to exist: ${path}")
  endif()
  file(READ "${path}" _actual)
  if(NOT "${_actual}" STREQUAL "${expected}")
    message(FATAL_ERROR "[${case_name}] unexpected content in ${path}:\nexpected: '${expected}'\nactual:   '${_actual}'")
  endif()
endfunction()

function(_expect_file_absent case_name path)
  if(EXISTS "${path}")
    message(FATAL_ERROR "[${case_name}] expected file to be absent: ${path}")
  endif()
endfunction()

function(_expect_noop_build case_name out err)
  string(REGEX REPLACE "[ \t\r\n]+" " " _combined "${out}\n${err}")
  if(_combined MATCHES "Staging Vector XL runtime DLL|Checking Vector XL runtime DLL")
    message(FATAL_ERROR "[${case_name}] expected no-op build, but staging rule ran:\n${out}\n${err}")
  endif()
  if(DEFINED GENERATOR AND GENERATOR MATCHES "Ninja")
    _expect_contains("${case_name}" "${_combined}" "ninja: no work to do\\.")
  endif()
endfunction()

set(_src_stage "${WORK_DIR}/src_stage")
file(MAKE_DIRECTORY "${_src_stage}")
file(WRITE "${_src_stage}/CMakeLists.txt" [=[
cmake_minimum_required(VERSION 3.21)
project(vehicle_sil_vector_xl_stage_test LANGUAGES NONE)
if(DEFINED TEST_PTR_SIZE)
  set(CMAKE_SIZEOF_VOID_P "${TEST_PTR_SIZE}")
elseif(NOT DEFINED CMAKE_SIZEOF_VOID_P)
  set(CMAKE_SIZEOF_VOID_P 8)
endif()
include("${TEST_VECTOR_XL_MODULE}")
vehicle_sil_find_vector_xl(_vxl_found)
if(NOT _vxl_found)
  message(FATAL_ERROR "Expected Vector XL SDK to be found")
endif()
add_custom_target(dummy_bridge)
vehicle_sil_stage_vector_xl_dll(dummy_bridge DEST_DIR "${CMAKE_CURRENT_BINARY_DIR}/out")
]=])

set(_sdk_stage_a "${WORK_DIR}/sdks/Stage SDK A")
set(_sdk_stage_b "${WORK_DIR}/sdks/Stage SDK B")
_make_sdk("${_sdk_stage_a}" DLL_CONTENT "synthetic dll A v1\n")
_make_sdk("${_sdk_stage_b}" DLL_CONTENT "synthetic dll B v1\n")

set(_b_stage "${WORK_DIR}/b_stage")
set(_out_dir "${_b_stage}/out")
set(_out_dll "${_out_dir}/vxlapi64.dll")
set(_other_dll "${_out_dir}/other.dll")
_make_file("${_other_dll}" "unrelated runtime dll\n")

# 9a. Initial SDK A configure & build -> DLL A staged, unrelated other.dll preserved.
_run_configure("${_b_stage}" SRC_DIR "${_src_stage}" ENV_PUBLIC "${_empty_public}"
  ARGS "-DVEHICLE_SIL_VECTOR_XL_DIR=${_sdk_stage_a}"
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[stage_a_cfg] configure failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_run_build("${_b_stage}" dummy_bridge _rc _out _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[stage_a_build] build failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_expect_file_content("stage_a_build" "${_out_dll}" "synthetic dll A v1\n")
_expect_file_content("stage_a_build_other" "${_other_dll}" "unrelated runtime dll\n")

# 9b. No-op rebuild (and no-op reconfigure + rebuild) -> zero staging work.
file(TIMESTAMP "${_out_dll}" _ts_before UTC)
_run_build("${_b_stage}" dummy_bridge _rc _out _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[stage_noop_build] build failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_expect_noop_build("stage_noop_build" "${_out}" "${_err}")
file(TIMESTAMP "${_out_dll}" _ts_after UTC)
if(NOT "${_ts_before}" STREQUAL "${_ts_after}")
  message(FATAL_ERROR "[stage_noop_build] output DLL timestamp changed on no-op rebuild")
endif()

_run_configure("${_b_stage}" SRC_DIR "${_src_stage}" ENV_PUBLIC "${_empty_public}"
  ARGS "-DVEHICLE_SIL_VECTOR_XL_DIR=${_sdk_stage_a}"
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[stage_noop_recfg] configure failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_run_build("${_b_stage}" dummy_bridge _rc _out _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[stage_noop_recfg_build] build failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_expect_noop_build("stage_noop_recfg_build" "${_out}" "${_err}")

# 9c. Same SDK A, DLL-only content update -> normal rebuild (without reconfigure) updates output DLL.
set(_stage_stamp "${_b_stage}/CMakeFiles/dummy_bridge_vxlapi_dll.stamp")
if(NOT EXISTS "${_stage_stamp}")
  set(_stage_stamp "${_b_stage}/CMakeFiles/dummy_bridge_vxlapi_dll_Release.stamp")
endif()
set(_src_a_dll "${_sdk_stage_a}/bin/vxlapi64.dll")
file(WRITE "${_src_a_dll}" "synthetic dll A v2\n")
foreach(_attempt RANGE 1 3)
  if(EXISTS "${_stage_stamp}" AND "${_stage_stamp}" IS_NEWER_THAN "${_src_a_dll}")
    execute_process(COMMAND "${CMAKE_COMMAND}" -E sleep 1)
    file(TOUCH "${_src_a_dll}")
  else()
    break()
  endif()
endforeach()
_run_build("${_b_stage}" dummy_bridge _rc _out _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[stage_dll_only_update] build failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_expect_file_content("stage_dll_only_update" "${_out_dll}" "synthetic dll A v2\n")
_expect_file_content("stage_dll_only_update_other" "${_other_dll}" "unrelated runtime dll\n")

# Post-update rebuild must be a no-op again.
_run_build("${_b_stage}" dummy_bridge _rc _out _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[stage_dll_only_noop] build failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_expect_noop_build("stage_dll_only_noop" "${_out}" "${_err}")

# 9d. SDK A -> SDK B switch (even though SDK B's DLL has an older mtime than SDK A v2) -> DLL B staged.
_run_configure("${_b_stage}" SRC_DIR "${_src_stage}" ENV_PUBLIC "${_empty_public}"
  ARGS "-DVEHICLE_SIL_VECTOR_XL_DIR=${_sdk_stage_b}"
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[stage_switch_b_cfg] configure failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_run_build("${_b_stage}" dummy_bridge _rc _out _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[stage_switch_b_build] build failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_expect_file_content("stage_switch_b_build" "${_out_dll}" "synthetic dll B v1\n")
_expect_file_content("stage_switch_b_other" "${_other_dll}" "unrelated runtime dll\n")

# 9e. SDK B -> no-DLL SDK C switch -> stale build-copied DLL B is safely removed; other.dll preserved.
_run_configure("${_b_stage}" SRC_DIR "${_src_stage}" ENV_PUBLIC "${_empty_public}"
  ARGS "-DVEHICLE_SIL_VECTOR_XL_DIR=${_sdk_no_dll}"
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[stage_switch_nodll_cfg] configure failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_run_build("${_b_stage}" dummy_bridge _rc _out _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[stage_switch_nodll_build] build failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_expect_file_absent("stage_switch_nodll_build" "${_out_dll}")
_expect_file_content("stage_switch_nodll_other" "${_other_dll}" "unrelated runtime dll\n")

# No-op rebuild on no-DLL SDK C stays clean.
_run_build("${_b_stage}" dummy_bridge _rc _out _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[stage_nodll_noop] build failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_expect_noop_build("stage_nodll_noop" "${_out}" "${_err}")

# 9f. no-DLL SDK C -> DLL-having SDK A switch -> DLL A appears again.
_run_configure("${_b_stage}" SRC_DIR "${_src_stage}" ENV_PUBLIC "${_empty_public}"
  ARGS "-DVEHICLE_SIL_VECTOR_XL_DIR=${_sdk_stage_a}"
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[stage_nodll_to_a_cfg] configure failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_run_build("${_b_stage}" dummy_bridge _rc _out _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[stage_nodll_to_a_build] build failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_expect_file_content("stage_nodll_to_a_build" "${_out_dll}" "synthetic dll A v2\n")
_expect_file_content("stage_nodll_to_a_other" "${_other_dll}" "unrelated runtime dll\n")

# 9g. User-modified DLL protection: if user modifies a previously build-copied DLL and switches to
#     a no-DLL SDK, the modified DLL MUST be preserved with a warning (never deleted).
file(WRITE "${_out_dll}" "user modified dll\n")
_run_configure("${_b_stage}" SRC_DIR "${_src_stage}" ENV_PUBLIC "${_empty_public}"
  ARGS "-DVEHICLE_SIL_VECTOR_XL_DIR=${_sdk_no_dll}"
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[stage_user_mod_cfg] configure failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_run_build("${_b_stage}" dummy_bridge _rc _out _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[stage_user_mod_build] build failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_expect_file_content("stage_user_mod_preserved" "${_out_dll}" "user modified dll\n")
_expect_contains("stage_user_mod_warning" "${_out}\n${_err}" "preserving modified Vector XL DLL")
_expect_file_content("stage_user_mod_other" "${_other_dll}" "unrelated runtime dll\n")

# 9h. Manually user-placed DLL protection on a fresh no-DLL build: preserved untouched.
set(_b_user_dll "${WORK_DIR}/b_stage_user_placed")
set(_user_out_dll "${_b_user_dll}/out/vxlapi64.dll")
set(_user_other_dll "${_b_user_dll}/out/other.dll")
_make_file("${_user_out_dll}" "manually placed user dll\n")
_make_file("${_user_other_dll}" "unrelated dll\n")
_run_configure("${_b_user_dll}" SRC_DIR "${_src_stage}" ENV_PUBLIC "${_empty_public}"
  ARGS "-DVEHICLE_SIL_VECTOR_XL_DIR=${_sdk_no_dll}"
  OUT_RC _rc OUT_STDOUT _out OUT_STDERR _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[stage_user_placed_cfg] configure failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_run_build("${_b_user_dll}" dummy_bridge _rc _out _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "[stage_user_placed_build] build failed: rc=${_rc}\nout=${_out}\nerr=${_err}")
endif()
_expect_file_content("stage_user_placed_preserved" "${_user_out_dll}" "manually placed user dll\n")
_expect_file_content("stage_user_placed_other" "${_user_other_dll}" "unrelated dll\n")

file(REMOVE_RECURSE "${WORK_DIR}")
