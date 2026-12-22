include_guard(GLOBAL)

# Vector XL Driver Library discovery and cache management (Windows).
#
# Resolves vxlapi.h, the target-architecture import library (vxlapi64.lib / vxlapi.lib), and the
# optional runtime DLL (vxlapi64.dll / vxlapi.dll) from a single SDK directory so header, import
# library, and copied DLL are never mixed across SDK versions or leaked from System32.
#
# Must remain compatible with CMake 3.21.

# Probes a single candidate directory (either an SDK root or its bin/ directory) for header,
# target-architecture import library, and optional DLL without searching ambient/system paths.
function(_vehicle_sil_vector_xl_probe_candidate candidate_dir lib_name out_ok out_include out_lib out_dll out_missing)
  set(${out_ok} FALSE PARENT_SCOPE)
  set(${out_include} "" PARENT_SCOPE)
  set(${out_lib} "" PARENT_SCOPE)
  set(${out_dll} "" PARENT_SCOPE)
  set(${out_missing} "" PARENT_SCOPE)

  if("${candidate_dir}" STREQUAL "")
    set(${out_missing} "empty path" PARENT_SCOPE)
    return()
  endif()

  cmake_path(SET _cand NORMALIZE "${candidate_dir}")
  cmake_path(IS_ABSOLUTE _cand _is_abs)
  if(NOT _is_abs)
    get_filename_component(_cand "${_cand}" ABSOLUTE)
    cmake_path(SET _cand NORMALIZE "${_cand}")
  endif()

  if(NOT IS_DIRECTORY "${_cand}")
    set(${out_missing} "directory does not exist" PARENT_SCOPE)
    return()
  endif()

  set(_inc "")
  foreach(_dir IN ITEMS "${_cand}" "${_cand}/bin" "${_cand}/include")
    set(_hdr "${_dir}/vxlapi.h")
    if(EXISTS "${_hdr}" AND NOT IS_DIRECTORY "${_hdr}")
      cmake_path(SET _inc NORMALIZE "${_dir}")
      break()
    endif()
  endforeach()

  set(_lib "")
  foreach(_dir IN ITEMS "${_cand}" "${_cand}/bin" "${_cand}/lib")
    foreach(_fname IN ITEMS "${lib_name}.lib" "lib${lib_name}.dll.a" "lib${lib_name}.a")
      set(_lib_path "${_dir}/${_fname}")
      if(EXISTS "${_lib_path}" AND NOT IS_DIRECTORY "${_lib_path}")
        cmake_path(SET _lib NORMALIZE "${_lib_path}")
        break()
      endif()
    endforeach()
    if(NOT "${_lib}" STREQUAL "")
      break()
    endif()
  endforeach()

  set(_missing_items "")
  if("${_inc}" STREQUAL "")
    list(APPEND _missing_items "vxlapi.h")
  endif()
  if("${_lib}" STREQUAL "")
    list(APPEND _missing_items "${lib_name}.lib")
  endif()

  if(_missing_items)
    list(JOIN _missing_items " and " _missing_text)
    set(${out_missing} "missing ${_missing_text}" PARENT_SCOPE)
    return()
  endif()

  # Resolve the DLL strictly from the same SDK (NO_DEFAULT_PATH / no System32 fallback).
  set(_dll "")
  foreach(_dir IN ITEMS "${_cand}" "${_cand}/bin")
    set(_dll_path "${_dir}/${lib_name}.dll")
    if(EXISTS "${_dll_path}" AND NOT IS_DIRECTORY "${_dll_path}")
      cmake_path(SET _dll NORMALIZE "${_dll_path}")
      break()
    endif()
  endforeach()

  set(${out_ok} TRUE PARENT_SCOPE)
  set(${out_include} "${_inc}" PARENT_SCOPE)
  set(${out_lib} "${_lib}" PARENT_SCOPE)
  set(${out_dll} "${_dll}" PARENT_SCOPE)
  set(${out_missing} "" PARENT_SCOPE)
endfunction()

# Clears only the derived cache variables owned by Vector XL discovery so reconfigures never
# retain stale include/library/DLL paths across SDK switches or env-var changes.
function(_vehicle_sil_vector_xl_clear_derived_cache)
  unset(VEHICLE_SIL_VXLAPI_INCLUDE_DIR CACHE)
  unset(VEHICLE_SIL_VXLAPI_LIBRARY CACHE)
  unset(VEHICLE_SIL_VXLAPI_DLL CACHE)
  unset(VEHICLE_SIL_VXLAPI_INCLUDE_DIR PARENT_SCOPE)
  unset(VEHICLE_SIL_VXLAPI_LIBRARY PARENT_SCOPE)
  unset(VEHICLE_SIL_VXLAPI_DLL PARENT_SCOPE)
endfunction()

# Stores the derived results from a matched SDK into cache (leaving VEHICLE_SIL_VECTOR_XL_DIR
# untouched so env-var and auto-discovered paths are never persisted as manual user input).
function(_vehicle_sil_vector_xl_store_derived_cache include_dir library_path dll_path)
  set(VEHICLE_SIL_VXLAPI_INCLUDE_DIR "${include_dir}" CACHE PATH
      "Directory containing Vector XL Driver Library vxlapi.h (derived)" FORCE)
  set(VEHICLE_SIL_VXLAPI_LIBRARY "${library_path}" CACHE FILEPATH
      "Vector XL Driver Library import library (derived)" FORCE)
  mark_as_advanced(VEHICLE_SIL_VXLAPI_INCLUDE_DIR VEHICLE_SIL_VXLAPI_LIBRARY)
  unset(VEHICLE_SIL_VXLAPI_INCLUDE_DIR PARENT_SCOPE)
  unset(VEHICLE_SIL_VXLAPI_LIBRARY PARENT_SCOPE)
  if(NOT "${dll_path}" STREQUAL "")
    set(VEHICLE_SIL_VXLAPI_DLL "${dll_path}" CACHE FILEPATH
        "Vector XL Driver Library runtime DLL from the matched SDK (derived)" FORCE)
    mark_as_advanced(VEHICLE_SIL_VXLAPI_DLL)
    unset(VEHICLE_SIL_VXLAPI_DLL PARENT_SCOPE)
  else()
    unset(VEHICLE_SIL_VXLAPI_DLL CACHE)
    unset(VEHICLE_SIL_VXLAPI_DLL PARENT_SCOPE)
  endif()
endfunction()

# vehicle_sil_find_vector_xl(<out-found-var>)
#
# Search order:
#   1. Explicit non-empty CMake cache variable VEHICLE_SIL_VECTOR_XL_DIR (invalid -> FATAL_ERROR,
#      even when VEHICLE_SIL_REQUIRE_VECTOR_XL=OFF; never falls back to another SDK).
#   2. Non-empty environment variable VEHICLE_SIL_VECTOR_XL_DIR (not persisted to CMake cache;
#      invalid -> FATAL_ERROR; never falls back to another SDK).
#   3. Auto-discovery: CMAKE_PREFIX_PATH entries, then %PUBLIC%/Documents/Vector/XL Driver Library*
#      in CMake natural descending order (newest first), selecting the first candidate containing
#      both vxlapi.h and the target-architecture import library (vxlapi64.lib / vxlapi.lib).
function(vehicle_sil_find_vector_xl out_found)
  set(${out_found} FALSE PARENT_SCOPE)

  # Keep user-specified CMake cache variable separate from environment and auto-discovered results.
  set(VEHICLE_SIL_VECTOR_XL_DIR ""
      CACHE PATH "Vector XL Driver Library folder (with vxlapi.h and vxlapi64.lib, usually in bin/)")
  option(VEHICLE_SIL_REQUIRE_VECTOR_XL "Fail the configuration if the XL Driver Library is not found" OFF)

  if(CMAKE_SIZEOF_VOID_P EQUAL 8)
    set(_lib_name vxlapi64)
  else()
    set(_lib_name vxlapi)
  endif()

  # Always re-evaluate derived cache variables on every configure/reconfigure.
  _vehicle_sil_vector_xl_clear_derived_cache()
  unset(VEHICLE_SIL_VXLAPI_INCLUDE_DIR PARENT_SCOPE)
  unset(VEHICLE_SIL_VXLAPI_LIBRARY PARENT_SCOPE)
  unset(VEHICLE_SIL_VXLAPI_DLL PARENT_SCOPE)

  set(_found FALSE)
  set(_found_source "")
  set(_found_inc "")
  set(_found_lib "")
  set(_found_dll "")

  # 1. Explicit CMake variable (-DVEHICLE_SIL_VECTOR_XL_DIR=...).
  if(NOT "${VEHICLE_SIL_VECTOR_XL_DIR}" STREQUAL "")
    _vehicle_sil_vector_xl_probe_candidate(
      "${VEHICLE_SIL_VECTOR_XL_DIR}" "${_lib_name}"
      _ok _inc _lib _dll _missing)
    if(NOT _ok)
      message(FATAL_ERROR
        "vehicle-sil: invalid VEHICLE_SIL_VECTOR_XL_DIR=\"${VEHICLE_SIL_VECTOR_XL_DIR}\" (${_missing}); "
        "expected vxlapi.h and ${_lib_name}.lib in that folder or its bin/include/lib subdirectories. "
        "Fix the path or clear it with -DVEHICLE_SIL_VECTOR_XL_DIR=\"\".")
    endif()
    set(_found TRUE)
    set(_found_source "VEHICLE_SIL_VECTOR_XL_DIR")
    set(_found_inc "${_inc}")
    set(_found_lib "${_lib}")
    set(_found_dll "${_dll}")
  endif()

  # 2. Environment variable VEHICLE_SIL_VECTOR_XL_DIR (when no explicit CMake dir is set).
  set(_env_dir "$ENV{VEHICLE_SIL_VECTOR_XL_DIR}")
  if(NOT _found AND NOT "${_env_dir}" STREQUAL "")
    _vehicle_sil_vector_xl_probe_candidate(
      "${_env_dir}" "${_lib_name}"
      _ok _inc _lib _dll _missing)
    if(NOT _ok)
      message(FATAL_ERROR
        "vehicle-sil: invalid environment variable VEHICLE_SIL_VECTOR_XL_DIR=\"${_env_dir}\" (${_missing}); "
        "expected vxlapi.h and ${_lib_name}.lib in that folder or its bin/include/lib subdirectories. "
        "Fix or unset VEHICLE_SIL_VECTOR_XL_DIR.")
    endif()
    set(_found TRUE)
    set(_found_source "ENV{VEHICLE_SIL_VECTOR_XL_DIR}")
    set(_found_inc "${_inc}")
    set(_found_lib "${_lib}")
    set(_found_dll "${_dll}")
  endif()

  # 3. Auto-discovery: existing CMAKE_PREFIX_PATH entries, then standard
  #    %PUBLIC%/Documents/Vector/XL Driver Library* (natural descending order, newest first).
  set(_skipped_incomplete 0)
  set(_public_searched "")
  if(NOT _found)
    set(_prefix_candidates "")
    foreach(_p IN LISTS CMAKE_PREFIX_PATH)
      if(NOT "${_p}" STREQUAL "")
        cmake_path(SET _p_norm NORMALIZE "${_p}")
        if(NOT "${_p_norm}" IN_LIST _prefix_candidates)
          list(APPEND _prefix_candidates "${_p_norm}")
        endif()
      endif()
    endforeach()
    if(NOT "$ENV{CMAKE_PREFIX_PATH}" STREQUAL "")
      cmake_path(CONVERT "$ENV{CMAKE_PREFIX_PATH}" TO_CMAKE_PATH_LIST _env_prefixes NORMALIZE)
      foreach(_p IN LISTS _env_prefixes)
        if(NOT "${_p}" STREQUAL "" AND NOT "${_p}" IN_LIST _prefix_candidates)
          list(APPEND _prefix_candidates "${_p}")
        endif()
      endforeach()
    endif()

    foreach(_cand IN LISTS _prefix_candidates)
      _vehicle_sil_vector_xl_probe_candidate(
        "${_cand}" "${_lib_name}"
        _ok _inc _lib _dll _missing)
      if(_ok)
        set(_found TRUE)
        set(_found_source "CMAKE_PREFIX_PATH")
        set(_found_inc "${_inc}")
        set(_found_lib "${_lib}")
        set(_found_dll "${_dll}")
        break()
      endif()
    endforeach()
  endif()

  if(NOT _found)
    set(_public_root "$ENV{PUBLIC}")
    if(NOT "${_public_root}" STREQUAL "")
      cmake_path(SET _vector_dir NORMALIZE "${_public_root}/Documents/Vector")
      set(_public_searched "${_vector_dir}/XL Driver Library*")
      if(IS_DIRECTORY "${_vector_dir}")
        file(GLOB _public_entries LIST_DIRECTORIES true RELATIVE "${_vector_dir}" "${_vector_dir}/XL Driver Library*")
        set(_public_names "")
        foreach(_entry IN LISTS _public_entries)
          if(IS_DIRECTORY "${_vector_dir}/${_entry}")
            list(APPEND _public_names "${_entry}")
          endif()
        endforeach()
        if(_public_names)
          list(SORT _public_names COMPARE NATURAL ORDER DESCENDING)
        endif()
        foreach(_name IN LISTS _public_names)
          set(_cand "${_vector_dir}/${_name}")
          _vehicle_sil_vector_xl_probe_candidate(
            "${_cand}" "${_lib_name}"
            _ok _inc _lib _dll _missing)
          if(_ok)
            set(_found TRUE)
            set(_found_source "auto-detected")
            set(_found_inc "${_inc}")
            set(_found_lib "${_lib}")
            set(_found_dll "${_dll}")
            break()
          else()
            math(EXPR _skipped_incomplete "${_skipped_incomplete} + 1")
          endif()
        endforeach()
      endif()
    endif()
  endif()

  if(NOT _found)
    if(NOT "${_public_searched}" STREQUAL "")
      if(_skipped_incomplete GREATER 0)
        set(_reason "no complete SDK in ${_public_searched} (${_skipped_incomplete} incomplete candidate(s) skipped)")
      else()
        set(_reason "no matching SDK in ${_public_searched}")
      endif()
    else()
      set(_reason "PUBLIC environment variable is unset")
    endif()
    string(CONCAT _msg
      "vehicle-sil: Vector XL Driver Library not found (vxlapi.h / ${_lib_name}.lib; ${_reason}); "
      "the Vector XL bridge is not built. "
      "Specify -DVEHICLE_SIL_VECTOR_XL_DIR=<dir> or set the VEHICLE_SIL_VECTOR_XL_DIR environment variable.")
    if(VEHICLE_SIL_REQUIRE_VECTOR_XL)
      message(FATAL_ERROR "${_msg}")
    endif()
    message(STATUS "${_msg}")
    return()
  endif()

  _vehicle_sil_vector_xl_store_derived_cache("${_found_inc}" "${_found_lib}" "${_found_dll}")
  unset(VEHICLE_SIL_VXLAPI_INCLUDE_DIR PARENT_SCOPE)
  unset(VEHICLE_SIL_VXLAPI_LIBRARY PARENT_SCOPE)
  unset(VEHICLE_SIL_VXLAPI_DLL PARENT_SCOPE)

  if(NOT "${_found_dll}" STREQUAL "")
    message(STATUS "vehicle-sil: Vector XL Driver Library (${_found_source}): ${_found_lib} (include: ${_found_inc}, dll: ${_found_dll})")
  else()
    message(STATUS "vehicle-sil: Vector XL Driver Library (${_found_source}): ${_found_lib} (include: ${_found_inc}, ${_lib_name}.dll not found in this SDK; skipping post-build copy)")
  endif()

  set(${out_found} TRUE PARENT_SCOPE)
endfunction()

# vehicle_sil_stage_vector_xl_dll(<target> [DEST_DIR <dir>] [DLL <path>])
#
# Stages VEHICLE_SIL_VXLAPI_DLL (or explicit DLL) into <target>'s runtime directory (or DEST_DIR)
# via a file-level custom command so DLL-only content updates run on normal rebuilds without
# requiring <target> to relink, no-op rebuilds do zero work, and switching to an SDK without a
# DLL safely removes only a DLL proven (by path + SHA-256 provenance) to have been copied by
# this build rule.
function(vehicle_sil_stage_vector_xl_dll target)
  cmake_parse_arguments(ARG "" "DEST_DIR;DLL" "" ${ARGN})
  if(ARG_UNPARSED_ARGUMENTS)
    message(FATAL_ERROR "vehicle_sil_stage_vector_xl_dll(${target}): unexpected arguments: ${ARG_UNPARSED_ARGUMENTS}")
  endif()

  if(DEFINED ARG_DEST_DIR AND NOT "${ARG_DEST_DIR}" STREQUAL "")
    set(_dest_dir_expr "${ARG_DEST_DIR}")
  else()
    set(_dest_dir_expr "$<TARGET_FILE_DIR:${target}>")
  endif()

  if(DEFINED ARG_DLL)
    set(_src_dll "${ARG_DLL}")
  else()
    set(_src_dll "${VEHICLE_SIL_VXLAPI_DLL}")
  endif()

  get_property(_is_multi GLOBAL PROPERTY GENERATOR_IS_MULTI_CONFIG)
  if(_is_multi)
    set(_cfg_suffix "_$<CONFIG>")
  else()
    set(_cfg_suffix "")
  endif()

  set(_base "${CMAKE_CURRENT_BINARY_DIR}/CMakeFiles/${target}_vxlapi_dll${_cfg_suffix}")
  set(_spec "${_base}.spec")
  set(_state "${_base}.state")
  set(_stamp "${_base}.stamp")

  # file(GENERATE) preserves mtime when content is unchanged (keeping no-op reconfigures clean),
  # and rewrites _spec when the selected DLL path or output directory changes (forcing Ninja and
  # Make to re-run even when switching to an older DLL or to an SDK without a DLL).
  file(GENERATE OUTPUT "${_spec}" CONTENT "SRC_DLL=${_src_dll}\nDEST_DIR=${_dest_dir_expr}\n")

  set(_deps "${_spec}")
  if(NOT "${_src_dll}" STREQUAL "")
    list(APPEND _deps "${_src_dll}")
    set(_comment "Staging Vector XL runtime DLL for ${target}")
  else()
    set(_comment "Checking Vector XL runtime DLL state for ${target}")
  endif()

  add_custom_command(
    OUTPUT "${_stamp}"
    COMMAND ${CMAKE_COMMAND}
            "-DDEST_DIR=${_dest_dir_expr}"
            "-DSRC_DLL=${_src_dll}"
            "-DSTATE_FILE=${_state}"
            "-DSTAMP_FILE=${_stamp}"
            "-DLOCK_DIR=${CMAKE_BINARY_DIR}/CMakeFiles"
            -P "${CMAKE_CURRENT_FUNCTION_LIST_DIR}/VehicleSilStageVectorXlDll.cmake"
    DEPENDS ${_deps}
    COMMENT "${_comment}"
    VERBATIM)

  set(_stage_target "${target}_stage_vector_xl_dll")
  add_custom_target(${_stage_target} DEPENDS "${_stamp}")
  add_dependencies(${target} ${_stage_target})
endfunction()
