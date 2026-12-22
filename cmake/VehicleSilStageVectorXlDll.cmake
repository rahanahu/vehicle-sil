# SPDX-License-Identifier: MIT
#
# Script mode (cmake -P): stages the matched Vector XL SDK runtime DLL into DEST_DIR and
# records its path + SHA-256 in STATE_FILE so switching to a different DLL path or an SDK
# without a DLL can safely remove only a file proven to have been copied by this build rule.
#
# Usage:
#   cmake -DDEST_DIR=<dir> -DSTATE_FILE=<file> -DSTAMP_FILE=<file>
#         [-DSRC_DLL=<dll>] [-DLOCK_DIR=<dir>] -P VehicleSilStageVectorXlDll.cmake
cmake_minimum_required(VERSION 3.21)

foreach(_req IN ITEMS DEST_DIR STATE_FILE STAMP_FILE)
  if(NOT DEFINED ${_req} OR "${${_req}}" STREQUAL "")
    message(FATAL_ERROR "VehicleSilStageVectorXlDll.cmake: -D${_req}=<path> is required")
  endif()
endforeach()

cmake_path(SET _dest_dir NORMALIZE "${DEST_DIR}")
cmake_path(ABSOLUTE_PATH _dest_dir NORMALIZE)
string(REGEX REPLACE "/+$" "" _dest_key "${_dest_dir}")
if(WIN32)
  string(TOLOWER "${_dest_key}" _dest_key)
endif()
string(SHA256 _dest_hash "${_dest_key}")

if(DEFINED LOCK_DIR AND NOT "${LOCK_DIR}" STREQUAL "")
  cmake_path(SET _lock_dir NORMALIZE "${LOCK_DIR}")
  cmake_path(ABSOLUTE_PATH _lock_dir NORMALIZE)
else()
  set(_lock_dir "${_dest_dir}")
endif()
file(MAKE_DIRECTORY "${_lock_dir}")

# Reuse the same per-DEST_DIR lock file convention as VehicleSilCopyDlls.cmake so parallel
# Ninja targets writing into the same output directory never collide.
set(_lock_file "${_lock_dir}/vehicle_sil_dll_${_dest_hash}.lock")
file(LOCK "${_lock_file}" GUARD PROCESS RESULT_VARIABLE _lock_result TIMEOUT 60)
if(NOT _lock_result STREQUAL "0")
  message(FATAL_ERROR "VehicleSilStageVectorXlDll.cmake: failed to acquire lock ${_lock_file}: ${_lock_result}")
endif()

# Read previous provenance record (line 1: 64-hex SHA-256, line 2: normalized destination path).
set(_prev_sha256 "")
set(_prev_path "")
if(EXISTS "${STATE_FILE}" AND NOT IS_DIRECTORY "${STATE_FILE}")
  file(READ "${STATE_FILE}" _state_raw)
  string(REPLACE "\r\n" "\n" _state_raw "${_state_raw}")
  string(FIND "${_state_raw}" "\n" _nl1)
  if(_nl1 GREATER 0)
    string(SUBSTRING "${_state_raw}" 0 ${_nl1} _cand_sha)
    math(EXPR _line2_start "${_nl1} + 1")
    string(SUBSTRING "${_state_raw}" ${_line2_start} -1 _cand_path)
    string(REGEX REPLACE "\n.*$" "" _cand_path "${_cand_path}")
    string(LENGTH "${_cand_sha}" _cand_sha_len)
    if(_cand_sha_len EQUAL 64 AND _cand_sha MATCHES "^[0-9a-fA-F]+$" AND NOT "${_cand_path}" STREQUAL "")
      string(TOLOWER "${_cand_sha}" _prev_sha256)
      cmake_path(SET _prev_path NORMALIZE "${_cand_path}")
    endif()
  endif()
endif()

set(_src_dll "")
set(_new_dst "")
if(DEFINED SRC_DLL AND NOT "${SRC_DLL}" STREQUAL "")
  if(NOT EXISTS "${SRC_DLL}" OR IS_DIRECTORY "${SRC_DLL}")
    message(FATAL_ERROR "VehicleSilStageVectorXlDll.cmake: Vector XL runtime DLL not found: ${SRC_DLL}")
  endif()
  cmake_path(SET _src_dll NORMALIZE "${SRC_DLL}")
  cmake_path(ABSOLUTE_PATH _src_dll NORMALIZE)
  cmake_path(GET _src_dll FILENAME _dll_name)
  cmake_path(SET _new_dst NORMALIZE "${_dest_dir}/${_dll_name}")
endif()

set(_prev_cmp "${_prev_path}")
set(_new_cmp "${_new_dst}")
if(WIN32)
  string(TOLOWER "${_prev_cmp}" _prev_cmp)
  string(TOLOWER "${_new_cmp}" _new_cmp)
endif()

# Safely remove a previously build-copied DLL only when switching away from its destination path
# and its current on-disk bytes still match the SHA-256 we copied.
if(NOT "${_prev_path}" STREQUAL "" AND NOT "${_prev_cmp}" STREQUAL "${_new_cmp}")
  if(EXISTS "${_prev_path}" AND NOT IS_DIRECTORY "${_prev_path}")
    if(IS_SYMLINK "${_prev_path}")
      message(WARNING
        "vehicle-sil: preserving symlinked Vector XL DLL '${_prev_path}' "
        "(replaced externally since copied by this build; remove it manually if no longer wanted)")
    else()
      file(SHA256 "${_prev_path}" _cur_sha256)
      string(TOLOWER "${_cur_sha256}" _cur_sha256)
      if("${_cur_sha256}" STREQUAL "${_prev_sha256}")
        file(REMOVE "${_prev_path}")
        if(EXISTS "${_prev_path}")
          message(FATAL_ERROR
            "vehicle-sil: failed to remove stale Vector XL DLL '${_prev_path}' "
            "(close any running bridge process and remove it manually)")
        endif()
        message(STATUS "vehicle-sil: removed stale build-copied Vector XL DLL ${_prev_path}")
      else()
        message(WARNING
          "vehicle-sil: preserving modified Vector XL DLL '${_prev_path}' "
          "(contents changed since copied by this build; remove it manually if no longer wanted)")
      endif()
    endif()
  endif()
endif()

if(NOT "${_src_dll}" STREQUAL "")
  file(MAKE_DIRECTORY "${_dest_dir}")
  set(_same_file FALSE)
  if(EXISTS "${_new_dst}")
    file(REAL_PATH "${_src_dll}" _src_real)
    file(REAL_PATH "${_new_dst}" _dst_real)
    if(_src_real STREQUAL _dst_real)
      set(_same_file TRUE)
    endif()
  endif()

  if(_same_file)
    # Source and destination are the same file: do not copy and never record ownership for deletion.
    file(REMOVE "${STATE_FILE}")
  else()
    file(COPY_FILE "${_src_dll}" "${_new_dst}" ONLY_IF_DIFFERENT RESULT _copy_result)
    if(NOT _copy_result STREQUAL "0")
      message(FATAL_ERROR "VehicleSilStageVectorXlDll.cmake: failed to copy ${_src_dll} to ${_new_dst}: ${_copy_result}")
    endif()
    file(SHA256 "${_new_dst}" _new_sha256)
    string(TOLOWER "${_new_sha256}" _new_sha256)
    get_filename_component(_state_dir "${STATE_FILE}" DIRECTORY)
    file(MAKE_DIRECTORY "${_state_dir}")
    file(WRITE "${STATE_FILE}" "${_new_sha256}\n${_new_dst}\n")
  endif()
else()
  file(REMOVE "${STATE_FILE}")
endif()

get_filename_component(_stamp_dir "${STAMP_FILE}" DIRECTORY)
file(MAKE_DIRECTORY "${_stamp_dir}")
file(WRITE "${STAMP_FILE}" "${_new_dst}\n")
