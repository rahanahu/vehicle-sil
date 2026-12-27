# SPDX-License-Identifier: MIT
# Unit tests for cmake/VehicleSilDependencies.cmake `_vehicle_sil_patched_source`:
# - On WIN32, passes `-c core.longpaths=true` strictly to the `git apply` invocation (never global config).
# - On non-WIN32, omits `-c core.longpaths=true`.
# - On real Windows hosts, applies a patch to a >260-character path with global/system git config disabled.
# Must remain compatible with CMake 3.21.

if(NOT DEFINED DEPS)
  get_filename_component(_repo "${CMAKE_CURRENT_LIST_DIR}/../.." ABSOLUTE)
  set(DEPS "${_repo}/cmake/VehicleSilDependencies.cmake")
endif()

if(NOT DEFINED WORK_DIR)
  set(WORK_DIR "${CMAKE_CURRENT_BINARY_DIR}/_test_dependencies_patch")
endif()

file(REMOVE_RECURSE "${WORK_DIR}")
file(MAKE_DIRECTORY "${WORK_DIR}")

function(_create_fake_git out_exe)
  if(WIN32)
    set(_script "${WORK_DIR}/fake_git.cmd")
    file(WRITE "${_script}"
"@echo off\r\n"
"if \"%~1\"==\"--version\" (\r\n"
"  echo git version 2.40.0\r\n"
"  exit /b 0\r\n"
")\r\n"
"echo ARGS: %*>> \"%FAKE_GIT_LOG%\"\r\n"
"if \"%~1\"==\"rev-parse\" exit /b 1\r\n"
"exit /b 0\r\n")
  else()
    set(_script "${WORK_DIR}/fake_git.sh")
    file(WRITE "${_script}"
"#!/bin/sh\n"
"if [ \"$1\" = \"--version\" ]; then\n"
"  echo \"git version 2.40.0\"\n"
"  exit 0\n"
"fi\n"
"printf 'ARGS:' >> \"$FAKE_GIT_LOG\"\n"
"for a in \"$@\"; do\n"
"  printf ' %s' \"$a\" >> \"$FAKE_GIT_LOG\"\n"
"done\n"
"printf '\\n' >> \"$FAKE_GIT_LOG\"\n"
"if [ \"$1\" = \"rev-parse\" ]; then\n"
"  exit 1\n"
"fi\n"
"exit 0\n")
    file(CHMOD "${_script}" PERMISSIONS OWNER_READ OWNER_WRITE OWNER_EXECUTE GROUP_READ GROUP_EXECUTE WORLD_READ WORLD_EXECUTE)
  endif()
  set(${out_exe} "${_script}" PARENT_SCOPE)
endfunction()

function(_write_fixture case_dir rel_file)
  set(_ext "${case_dir}/external/demo")
  set(_pat "${case_dir}/patches/demo")
  set(_src "${case_dir}/src")
  get_filename_component(_file_dir "${_ext}/${rel_file}" DIRECTORY)
  file(MAKE_DIRECTORY "${_file_dir}" "${_pat}" "${_src}")
  file(WRITE "${_ext}/${rel_file}" "before\n")
  file(WRITE "${_pat}/0001-update.patch"
"diff --git a/${rel_file} b/${rel_file}\n"
"--- a/${rel_file}\n"
"+++ b/${rel_file}\n"
"@@ -1 +1 @@\n"
"-before\n"
"+after\n")
  file(WRITE "${_src}/CMakeLists.txt"
"cmake_minimum_required(VERSION 3.21)\n"
"project(test_patched_source LANGUAGES NONE)\n"
"if(DEFINED FORCE_WIN32)\n"
"  set(WIN32 \"\${FORCE_WIN32}\")\n"
"endif()\n"
"add_library(SilKit::SilKit INTERFACE IMPORTED)\n"
"include(\"\${DEPS}\")\n"
"set(VEHICLE_SIL_EXTERNAL_DIR \"\${CASE_DIR}/external\")\n"
"set(VEHICLE_SIL_PATCH_DIR \"\${CASE_DIR}/patches\")\n"
"_vehicle_sil_patched_source(demo _patched)\n"
"file(WRITE \"\${CMAKE_CURRENT_BINARY_DIR}/patched_path.txt\" \"\${_patched}\")\n")
endfunction()

_create_fake_git(_fake_git)

set(_gen_args "")
if(DEFINED GENERATOR AND NOT GENERATOR STREQUAL "")
  list(APPEND _gen_args -G "${GENERATOR}")
endif()

# Case 1: WIN32=TRUE -> passes `-c core.longpaths=true` immediately before `apply`, not to `rev-parse`.
set(_win_case "${WORK_DIR}/case_win32")
_write_fixture("${_win_case}" "hello.txt")
set(_win_log "${_win_case}/git.log")
set(ENV{FAKE_GIT_LOG} "${_win_log}")
execute_process(
  COMMAND ${CMAKE_COMMAND} ${_gen_args}
          -S "${_win_case}/src"
          -B "${_win_case}/build"
          "-DDEPS=${DEPS}"
          "-DCASE_DIR=${_win_case}"
          -DFORCE_WIN32=1
          "-DGIT_EXECUTABLE=${_fake_git}"
  RESULT_VARIABLE _rc
  OUTPUT_VARIABLE _out
  ERROR_VARIABLE _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "WIN32=1 configure failed (rc=${_rc}):\n${_out}\n${_err}")
endif()
if(NOT EXISTS "${_win_log}")
  message(FATAL_ERROR "WIN32=1 fake git log was not created")
endif()
file(READ "${_win_log}" _win_calls)
if(NOT _win_calls MATCHES "ARGS: -c core\\.longpaths=true apply --ignore-whitespace --verbose")
  message(FATAL_ERROR "Expected `-c core.longpaths=true apply` on WIN32=1, got:\n${_win_calls}")
endif()
if(_win_calls MATCHES "core\\.longpaths=true[^\n]*rev-parse")
  message(FATAL_ERROR "core.longpaths=true must not be passed to rev-parse:\n${_win_calls}")
endif()

# Case 2: WIN32=FALSE -> omits `-c core.longpaths=true`.
set(_posix_case "${WORK_DIR}/case_posix")
_write_fixture("${_posix_case}" "hello.txt")
set(_posix_log "${_posix_case}/git.log")
set(ENV{FAKE_GIT_LOG} "${_posix_log}")
execute_process(
  COMMAND ${CMAKE_COMMAND} ${_gen_args}
          -S "${_posix_case}/src"
          -B "${_posix_case}/build"
          "-DDEPS=${DEPS}"
          "-DCASE_DIR=${_posix_case}"
          -DFORCE_WIN32=0
          "-DGIT_EXECUTABLE=${_fake_git}"
  RESULT_VARIABLE _rc
  OUTPUT_VARIABLE _out
  ERROR_VARIABLE _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "WIN32=0 configure failed (rc=${_rc}):\n${_out}\n${_err}")
endif()
file(READ "${_posix_log}" _posix_calls)
if(_posix_calls MATCHES "core\\.longpaths")
  message(FATAL_ERROR "Unexpected core.longpaths on WIN32=0:\n${_posix_calls}")
endif()
if(NOT _posix_calls MATCHES "ARGS: apply --ignore-whitespace --verbose")
  message(FATAL_ERROR "Expected plain `apply` on WIN32=0, got:\n${_posix_calls}")
endif()

# Case 3: On real Windows, verify real `git apply` succeeds on a >260-char path with global/system git config disabled.
if(WIN32)
  set(_long_case "${WORK_DIR}/case_real_longpath")
  set(_seg "very_long_directory_segment_for_windows_max_path_regression_0123456789")
  set(_rel "${_seg}/${_seg}/${_seg}/${_seg}/target.txt")
  _write_fixture("${_long_case}" "${_rel}")
  set(_empty_gitconfig "${_long_case}/empty.gitconfig")
  file(WRITE "${_empty_gitconfig}" "")
  set(ENV{GIT_CONFIG_NOSYSTEM} "1")
  set(ENV{GIT_CONFIG_GLOBAL} "${_empty_gitconfig}")
  execute_process(
    COMMAND ${CMAKE_COMMAND} ${_gen_args}
            -S "${_long_case}/src"
            -B "${_long_case}/build"
            "-DDEPS=${DEPS}"
            "-DCASE_DIR=${_long_case}"
    RESULT_VARIABLE _rc
    OUTPUT_VARIABLE _out
    ERROR_VARIABLE _err)
  if(NOT _rc EQUAL 0)
    message(FATAL_ERROR "Real Windows >260-char path configure failed (rc=${_rc}):\n${_out}\n${_err}")
  endif()
  file(READ "${_long_case}/build/patched_path.txt" _patched_dir)
  set(_target "${_patched_dir}/${_rel}")
  string(LENGTH "${_target}" _target_len)
  if(NOT _target_len GREATER 260)
    message(FATAL_ERROR "Test bug: target path length ${_target_len} is not > 260: ${_target}")
  endif()
  file(READ "${_target}" _patched_content)
  string(STRIP "${_patched_content}" _patched_content)
  if(NOT _patched_content STREQUAL "after")
    message(FATAL_ERROR "Expected patched content 'after' at ${_target}, got: '${_patched_content}'")
  endif()
endif()

# Helper to build a minimal fake external/sil-kit tree sufficient for _vehicle_sil_add_silkit().
function(_write_silkit_stub case_dir include_patch_0012)
  set(_ext "${case_dir}/external/sil-kit")
  set(_pat "${case_dir}/patches/sil-kit")
  set(_src "${case_dir}/src")
  file(MAKE_DIRECTORY "${_ext}/ThirdParty/asio/asio/include" "${_ext}/ThirdParty/fmt" "${_ext}/ThirdParty/spdlog"
                      "${_pat}" "${_src}")
  file(WRITE "${_ext}/CMakeLists.txt"
"cmake_minimum_required(VERSION 3.21)\n"
"if(NOT TARGET SilKit::SilKit)\n"
"  add_library(SilKit::SilKit INTERFACE IMPORTED GLOBAL)\n"
"endif()\n")
  file(WRITE "${_ext}/ThirdParty/asio/asio/include/asio.hpp" "// stub\n")
  file(WRITE "${_ext}/ThirdParty/fmt/CMakeLists.txt" "# stub\n")
  file(WRITE "${_ext}/ThirdParty/spdlog/CMakeLists.txt" "# stub\n")
  file(WRITE "${_ext}/hello.txt" "before\n")
  if(include_patch_0012)
    file(WRITE "${_pat}/0012-netsim-vasio-fix-target-endpoint-uaf-on-disconnect.patch"
"diff --git a/hello.txt b/hello.txt\n"
"--- a/hello.txt\n"
"+++ b/hello.txt\n"
"@@ -1 +1 @@\n"
"-before\n"
"+after\n")
  else()
    file(WRITE "${_pat}/0001-other.patch"
"diff --git a/hello.txt b/hello.txt\n"
"--- a/hello.txt\n"
"+++ b/hello.txt\n"
"@@ -1 +1 @@\n"
"-before\n"
"+after\n")
  endif()
endfunction()

# Case 4: Pre-defined external SilKit::SilKit -> VEHICLE_SIL_SILKIT_HAS_NETSIM_DEPARTURE_FIX is OFF
# (and overwrites any stale cached ON value).
set(_ext_silkit_case "${WORK_DIR}/case_external_silkit")
file(MAKE_DIRECTORY "${_ext_silkit_case}/src")
file(WRITE "${_ext_silkit_case}/src/CMakeLists.txt"
"cmake_minimum_required(VERSION 3.21)\n"
"project(test_external_silkit LANGUAGES NONE)\n"
"set(VEHICLE_SIL_SILKIT_HAS_NETSIM_DEPARTURE_FIX ON CACHE INTERNAL \"stale\" FORCE)\n"
"add_library(SilKit::SilKit INTERFACE IMPORTED)\n"
"include(\"\${DEPS}\")\n"
"file(WRITE \"\${CMAKE_CURRENT_BINARY_DIR}/flag.txt\" \"\${VEHICLE_SIL_SILKIT_HAS_NETSIM_DEPARTURE_FIX}\")\n")
execute_process(
  COMMAND ${CMAKE_COMMAND} ${_gen_args}
          -S "${_ext_silkit_case}/src"
          -B "${_ext_silkit_case}/build"
          "-DDEPS=${DEPS}"
  RESULT_VARIABLE _rc
  OUTPUT_VARIABLE _out
  ERROR_VARIABLE _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "External SilKit configure failed (rc=${_rc}):\n${_out}\n${_err}")
endif()
file(READ "${_ext_silkit_case}/build/flag.txt" _ext_flag)
if(NOT _ext_flag STREQUAL "OFF")
  message(FATAL_ERROR "Expected VEHICLE_SIL_SILKIT_HAS_NETSIM_DEPARTURE_FIX=OFF for external SilKit, got: '${_ext_flag}'")
endif()

# Case 5: Submodule SIL Kit with patch 0012 -> ON on fresh configure AND on stamp-unchanged reconfigure.
set(_patched_0012_case "${WORK_DIR}/case_patched_0012")
_write_silkit_stub("${_patched_0012_case}" ON)
set(_patched_0012_log "${_patched_0012_case}/git.log")
set(ENV{FAKE_GIT_LOG} "${_patched_0012_log}")
file(WRITE "${_patched_0012_case}/src/CMakeLists.txt"
"cmake_minimum_required(VERSION 3.21)\n"
"project(test_patched_0012 LANGUAGES NONE)\n"
"add_library(SilKit::SilKit INTERFACE IMPORTED)\n"
"include(\"\${DEPS}\")\n"
"set(VEHICLE_SIL_EXTERNAL_DIR \"\${CASE_DIR}/external\")\n"
"set(VEHICLE_SIL_PATCH_DIR \"\${CASE_DIR}/patches\")\n"
"_vehicle_sil_add_silkit()\n"
"file(WRITE \"\${CMAKE_CURRENT_BINARY_DIR}/flag.txt\" \"\${VEHICLE_SIL_SILKIT_HAS_NETSIM_DEPARTURE_FIX}\")\n")
execute_process(
  COMMAND ${CMAKE_COMMAND} ${_gen_args}
          -S "${_patched_0012_case}/src"
          -B "${_patched_0012_case}/build"
          "-DDEPS=${DEPS}"
          "-DCASE_DIR=${_patched_0012_case}"
          "-DGIT_EXECUTABLE=${_fake_git}"
  RESULT_VARIABLE _rc
  OUTPUT_VARIABLE _out
  ERROR_VARIABLE _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "Patched 0012 configure #1 failed (rc=${_rc}):\n${_out}\n${_err}")
endif()
file(READ "${_patched_0012_case}/build/flag.txt" _flag_1)
if(NOT _flag_1 STREQUAL "ON")
  message(FATAL_ERROR "Expected VEHICLE_SIL_SILKIT_HAS_NETSIM_DEPARTURE_FIX=ON with patch 0012, got: '${_flag_1}'")
endif()
# Reconfigure (stamp unchanged path) must keep ON.
execute_process(
  COMMAND ${CMAKE_COMMAND} ${_gen_args}
          -S "${_patched_0012_case}/src"
          -B "${_patched_0012_case}/build"
          "-DDEPS=${DEPS}"
          "-DCASE_DIR=${_patched_0012_case}"
          "-DGIT_EXECUTABLE=${_fake_git}"
  RESULT_VARIABLE _rc
  OUTPUT_VARIABLE _out
  ERROR_VARIABLE _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "Patched 0012 configure #2 (unchanged stamp) failed (rc=${_rc}):\n${_out}\n${_err}")
endif()
file(READ "${_patched_0012_case}/build/flag.txt" _flag_2)
if(NOT _flag_2 STREQUAL "ON")
  message(FATAL_ERROR "Expected VEHICLE_SIL_SILKIT_HAS_NETSIM_DEPARTURE_FIX=ON on unchanged-stamp reconfigure, got: '${_flag_2}'")
endif()

# Case 6: Removing patch 0012 in the same build directory flips the flag back to OFF (no stale cache).
file(REMOVE "${_patched_0012_case}/patches/sil-kit/0012-netsim-vasio-fix-target-endpoint-uaf-on-disconnect.patch")
file(WRITE "${_patched_0012_case}/patches/sil-kit/0001-other.patch"
"diff --git a/hello.txt b/hello.txt\n"
"--- a/hello.txt\n"
"+++ b/hello.txt\n"
"@@ -1 +1 @@\n"
"-before\n"
"+after\n")
execute_process(
  COMMAND ${CMAKE_COMMAND} ${_gen_args}
          -S "${_patched_0012_case}/src"
          -B "${_patched_0012_case}/build"
          "-DDEPS=${DEPS}"
          "-DCASE_DIR=${_patched_0012_case}"
          "-DGIT_EXECUTABLE=${_fake_git}"
  RESULT_VARIABLE _rc
  OUTPUT_VARIABLE _out
  ERROR_VARIABLE _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "Missing 0012 reconfigure failed (rc=${_rc}):\n${_out}\n${_err}")
endif()
file(READ "${_patched_0012_case}/build/flag.txt" _flag_3)
if(NOT _flag_3 STREQUAL "OFF")
  message(FATAL_ERROR "Expected VEHICLE_SIL_SILKIT_HAS_NETSIM_DEPARTURE_FIX=OFF without patch 0012, got: '${_flag_3}'")
endif()

# Case 7: Submodule SIL Kit with 0 patches at all -> OFF.
set(_no_patch_case "${WORK_DIR}/case_no_patches")
_write_silkit_stub("${_no_patch_case}" OFF)
file(REMOVE "${_no_patch_case}/patches/sil-kit/0001-other.patch")
file(WRITE "${_no_patch_case}/src/CMakeLists.txt"
"cmake_minimum_required(VERSION 3.21)\n"
"project(test_no_patches LANGUAGES NONE)\n"
"add_library(SilKit::SilKit INTERFACE IMPORTED)\n"
"include(\"\${DEPS}\")\n"
"set(VEHICLE_SIL_EXTERNAL_DIR \"\${CASE_DIR}/external\")\n"
"set(VEHICLE_SIL_PATCH_DIR \"\${CASE_DIR}/patches\")\n"
"_vehicle_sil_add_silkit()\n"
"file(WRITE \"\${CMAKE_CURRENT_BINARY_DIR}/flag.txt\" \"\${VEHICLE_SIL_SILKIT_HAS_NETSIM_DEPARTURE_FIX}\")\n")
execute_process(
  COMMAND ${CMAKE_COMMAND} ${_gen_args}
          -S "${_no_patch_case}/src"
          -B "${_no_patch_case}/build"
          "-DDEPS=${DEPS}"
          "-DCASE_DIR=${_no_patch_case}"
          "-DGIT_EXECUTABLE=${_fake_git}"
  RESULT_VARIABLE _rc
  OUTPUT_VARIABLE _out
  ERROR_VARIABLE _err)
if(NOT _rc EQUAL 0)
  message(FATAL_ERROR "No-patches configure failed (rc=${_rc}):\n${_out}\n${_err}")
endif()
file(READ "${_no_patch_case}/build/flag.txt" _flag_4)
if(NOT _flag_4 STREQUAL "OFF")
  message(FATAL_ERROR "Expected VEHICLE_SIL_SILKIT_HAS_NETSIM_DEPARTURE_FIX=OFF with 0 patches, got: '${_flag_4}'")
endif()

file(REMOVE_RECURSE "${WORK_DIR}")
