# SPDX-License-Identifier: MIT
#
# Script mode (cmake -P): resolves non-system transitive PE runtime DLL dependencies for a list
# of Windows shared libraries using file(GET_RUNTIME_DEPENDENCIES) restricted to trusted search
# directories and an explicit target-toolchain objdump path.
#
# Usage:
#   cmake -E env "PATH=<System32>;<SystemRoot>;<System32>\Wbem" \
#     cmake \
#       -DCMAKE_GET_RUNTIME_DEPENDENCIES_PLATFORM=windows+pe \
#       -DCMAKE_GET_RUNTIME_DEPENDENCIES_TOOL=objdump \
#       -DCMAKE_GET_RUNTIME_DEPENDENCIES_COMMAND=<path/to/objdump.exe> \
#       (-DLIBRARIES=<dll1;dll2;...> | -DLIBRARIES_FILE=<path>) \
#       (-DDIRECTORIES=<dir1;dir2;...> | -DDIRECTORIES_FILE=<path>) \
#       -DOUT_FILE=<path/to/output.txt> \
#       -P VehicleSilResolveRuntimeDeps.cmake
cmake_minimum_required(VERSION 3.21)

if(POLICY CMP0207)
  cmake_policy(SET CMP0207 NEW)
endif()

if(DEFINED LIBRARIES_FILE AND NOT "${LIBRARIES_FILE}" STREQUAL "")
  if(NOT EXISTS "${LIBRARIES_FILE}" OR IS_DIRECTORY "${LIBRARIES_FILE}")
    message(FATAL_ERROR "VehicleSilResolveRuntimeDeps.cmake: LIBRARIES_FILE not found: ${LIBRARIES_FILE}")
  endif()
  file(STRINGS "${LIBRARIES_FILE}" LIBRARIES ENCODING UTF-8)
endif()
if(DEFINED DIRECTORIES_FILE AND NOT "${DIRECTORIES_FILE}" STREQUAL "")
  if(NOT EXISTS "${DIRECTORIES_FILE}" OR IS_DIRECTORY "${DIRECTORIES_FILE}")
    message(FATAL_ERROR "VehicleSilResolveRuntimeDeps.cmake: DIRECTORIES_FILE not found: ${DIRECTORIES_FILE}")
  endif()
  file(STRINGS "${DIRECTORIES_FILE}" DIRECTORIES ENCODING UTF-8)
endif()

foreach(_var IN ITEMS LIBRARIES DIRECTORIES OUT_FILE CMAKE_GET_RUNTIME_DEPENDENCIES_COMMAND)
  if(NOT DEFINED ${_var} OR "${${_var}}" STREQUAL "")
    message(FATAL_ERROR "VehicleSilResolveRuntimeDeps.cmake: -D${_var}=... is required")
  endif()
endforeach()

if(NOT EXISTS "${CMAKE_GET_RUNTIME_DEPENDENCIES_COMMAND}" OR IS_DIRECTORY "${CMAKE_GET_RUNTIME_DEPENDENCIES_COMMAND}")
  message(FATAL_ERROR
    "VehicleSilResolveRuntimeDeps.cmake: objdump tool not found: ${CMAKE_GET_RUNTIME_DEPENDENCIES_COMMAND}")
endif()

set(_libs "")
foreach(_lib IN LISTS LIBRARIES)
  if("${_lib}" STREQUAL "")
    continue()
  endif()
  cmake_path(SET _norm_lib NORMALIZE "${_lib}")
  if(NOT EXISTS "${_norm_lib}" OR IS_DIRECTORY "${_norm_lib}")
    message(FATAL_ERROR "VehicleSilResolveRuntimeDeps.cmake: seed library not found: ${_norm_lib}")
  endif()
  if(NOT "${_norm_lib}" IN_LIST _libs)
    list(APPEND _libs "${_norm_lib}")
  endif()
endforeach()
if(NOT _libs)
  message(FATAL_ERROR "VehicleSilResolveRuntimeDeps.cmake: LIBRARIES must contain at least one existing file")
endif()

# Normalize and deduplicate trusted search directories while preserving caller precedence.
set(_dirs "")
set(_dir_keys "")
foreach(_dir IN LISTS DIRECTORIES)
  if("${_dir}" STREQUAL "")
    continue()
  endif()
  cmake_path(SET _norm_dir NORMALIZE "${_dir}")
  cmake_path(ABSOLUTE_PATH _norm_dir NORMALIZE)
  string(REGEX REPLACE "/+$" "" _norm_dir "${_norm_dir}")
  if(NOT IS_DIRECTORY "${_norm_dir}")
    continue()
  endif()
  string(TOLOWER "${_norm_dir}" _dir_key)
  if(NOT "${_dir_key}" IN_LIST _dir_keys)
    list(APPEND _dir_keys "${_dir_key}")
    list(APPEND _dirs "${_norm_dir}")
  endif()
endforeach()
if(NOT _dirs)
  message(FATAL_ERROR "VehicleSilResolveRuntimeDeps.cmake: DIRECTORIES must contain at least one existing directory")
endif()

# Build a case-insensitive regex matching files inside Windows SystemRoot (compatible with both
# CMP0207 OLD backslashes and CMP0207 NEW forward slashes).
set(_sysroot "$ENV{SystemRoot}")
if("${_sysroot}" STREQUAL "")
  set(_sysroot "C:/Windows")
endif()
cmake_path(SET _sysroot NORMALIZE "${_sysroot}")
string(REGEX REPLACE "/+$" "" _sysroot "${_sysroot}")
string(LENGTH "${_sysroot}" _sysroot_len)
set(_sysroot_regex "^")
math(EXPR _sysroot_last "${_sysroot_len} - 1")
foreach(_i RANGE 0 ${_sysroot_last})
  string(SUBSTRING "${_sysroot}" ${_i} 1 _ch)
  if(_ch STREQUAL "/" OR _ch STREQUAL "\\")
    string(APPEND _sysroot_regex "[/\\\\]")
  elseif(_ch MATCHES "^[A-Za-z]$")
    string(TOLOWER "${_ch}" _lo)
    string(TOUPPER "${_ch}" _hi)
    string(APPEND _sysroot_regex "[${_hi}${_lo}]")
  else()
    string(FIND ".^$+(){}[]|?*" "${_ch}" _special_idx)
    if(NOT _special_idx EQUAL -1)
      string(APPEND _sysroot_regex "\\${_ch}")
    else()
      string(APPEND _sysroot_regex "${_ch}")
    endif()
  endif()
endforeach()
string(APPEND _sysroot_regex "[/\\\\]")

file(GET_RUNTIME_DEPENDENCIES
  LIBRARIES ${_libs}
  DIRECTORIES ${_dirs}
  RESOLVED_DEPENDENCIES_VAR _resolved
  UNRESOLVED_DEPENDENCIES_VAR _unresolved
  CONFLICTING_DEPENDENCIES_PREFIX _conflicting
  PRE_EXCLUDE_REGEXES
    "^[Aa][Pp][Ii]-[Mm][Ss]-[Ww][Ii][Nn]-"
    "^[Ee][Xx][Tt]-[Mm][Ss]-[Ww][Ii][Nn]-"
  POST_EXCLUDE_REGEXES
    "${_sysroot_regex}"
)

# Resolve duplicates across multiple trusted DIRECTORIES deterministically by caller precedence.
if(_conflicting_FILENAMES)
  foreach(_cf IN LISTS _conflicting_FILENAMES)
    set(_chosen "")
    foreach(_dir_key IN LISTS _dir_keys)
      foreach(_cand IN LISTS _conflicting_${_cf})
        cmake_path(SET _cand_norm NORMALIZE "${_cand}")
        cmake_path(GET _cand_norm PARENT_PATH _cand_parent)
        string(REGEX REPLACE "/+$" "" _cand_parent "${_cand_parent}")
        string(TOLOWER "${_cand_parent}" _cand_parent_key)
        if(_cand_parent_key STREQUAL _dir_key)
          set(_chosen "${_cand_norm}")
          break()
        endif()
      endforeach()
      if(NOT "${_chosen}" STREQUAL "")
        break()
      endif()
    endforeach()
    if("${_chosen}" STREQUAL "")
      list(JOIN _conflicting_${_cf} "; " _cand_str)
      list(JOIN _dirs "; " _dirs_str)
      message(FATAL_ERROR
        "VehicleSilResolveRuntimeDeps.cmake: conflicting dependency '${_cf}' resolved outside trusted directories:\n"
        "  candidates: ${_cand_str}\n"
        "  trusted directories: ${_dirs_str}")
    endif()
    list(APPEND _resolved "${_chosen}")
  endforeach()
endif()

if(_unresolved)
  list(SORT _unresolved)
  list(JOIN _unresolved ", " _unresolved_str)
  list(JOIN _dirs "; " _dirs_str)
  message(FATAL_ERROR
    "VehicleSilResolveRuntimeDeps.cmake: unresolved transitive runtime DLL(s): ${_unresolved_str}\n"
    "  searched directories: ${_dirs_str}")
endif()

# Defense in depth: verify every resolved DLL resides in one of the trusted DIRECTORIES and
# deduplicate by case-insensitive filename.
set(_final "")
set(_seen_names "")
foreach(_dep IN LISTS _resolved)
  cmake_path(SET _dep_norm NORMALIZE "${_dep}")
  cmake_path(ABSOLUTE_PATH _dep_norm NORMALIZE)
  if(NOT EXISTS "${_dep_norm}" OR IS_DIRECTORY "${_dep_norm}")
    message(FATAL_ERROR "VehicleSilResolveRuntimeDeps.cmake: resolved DLL does not exist: ${_dep_norm}")
  endif()
  cmake_path(GET _dep_norm PARENT_PATH _dep_parent)
  string(REGEX REPLACE "/+$" "" _dep_parent "${_dep_parent}")
  string(TOLOWER "${_dep_parent}" _dep_parent_key)
  if(NOT "${_dep_parent_key}" IN_LIST _dir_keys)
    list(JOIN _dirs "; " _dirs_str)
    message(FATAL_ERROR
      "VehicleSilResolveRuntimeDeps.cmake: resolved DLL '${_dep_norm}' is outside trusted directories:\n"
      "  trusted directories: ${_dirs_str}")
  endif()
  cmake_path(GET _dep_norm FILENAME _dep_name)
  string(TOLOWER "${_dep_name}" _dep_name_key)
  if(NOT "${_dep_name_key}" IN_LIST _seen_names)
    list(APPEND _seen_names "${_dep_name_key}")
    list(APPEND _final "${_dep_norm}")
  endif()
endforeach()

list(SORT _final)
cmake_path(GET OUT_FILE PARENT_PATH _out_parent)
if(NOT "${_out_parent}" STREQUAL "")
  file(MAKE_DIRECTORY "${_out_parent}")
endif()
if(_final)
  list(JOIN _final "\n" _content)
  file(WRITE "${OUT_FILE}" "${_content}\n")
else()
  file(WRITE "${OUT_FILE}" "")
endif()
