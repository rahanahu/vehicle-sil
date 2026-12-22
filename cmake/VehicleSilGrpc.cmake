include_guard(GLOBAL)

include(${CMAKE_CURRENT_LIST_DIR}/VehicleSilHelpers.cmake)
include(${CMAKE_CURRENT_LIST_DIR}/VehicleSilPython.cmake)

# gRPC and Protocol Buffers for the control server and the control agent's link to it.
# Only with VEHICLE_SIL_BUILD_CONTROL_SERVER: the rest of vehicle-sil never needs them.
#
# gRPC is taken from find_package(gRPC CONFIG) (a system or MSYS2 package, vcpkg, ...) when it is
# found, otherwise built with FetchContent at a pinned version. To reuse a source tree that is
# already downloaded, pass -DFETCHCONTENT_SOURCE_DIR_GRPC=<path> (a standard FetchContent setting).
#
# Targets afterwards:
#   vehicle_sil::grpcpp           gRPC C++ (with protobuf)
#   vehicle_sil_protoc            the protoc executable (generator expression in VEHICLE_SIL_PROTOC)
#   vehicle_sil_grpc_cpp_plugin   the gRPC C++ plugin (generator expression in VEHICLE_SIL_GRPC_CPP_PLUGIN)

set(VEHICLE_SIL_GRPC_VERSION "1.76.0" CACHE STRING "gRPC version that FetchContent builds when none is found")
set(VEHICLE_SIL_GRPC_PREFIX "" CACHE PATH
    "Prebuilt static gRPC install prefix to use exclusively via find_package(CONFIG)")

function(_vehicle_sil_fetch_grpc)
  # FetchContent_Declare(SYSTEM) needs 3.25 and EXCLUDE_FROM_ALL 3.28.
  if(CMAKE_VERSION VERSION_LESS 3.28)
    message(FATAL_ERROR "vehicle-sil: building gRPC with FetchContent needs CMake 3.28 or newer "
                        "(this is ${CMAKE_VERSION}); install gRPC so that find_package(gRPC CONFIG) finds it, or update CMake")
  endif()
  include(FetchContent)
  # Normal variables in this function scope; gRPC's and its dependencies' option() calls take them
  # (CMP0077). Install rules are off: they fail when abseil is a subproject, and nothing installs it.
  set(gRPC_BUILD_TESTS OFF)
  set(gRPC_BUILD_CODEGEN ON)
  set(gRPC_INSTALL OFF)
  set(protobuf_INSTALL OFF)
  set(protobuf_BUILD_TESTS OFF)
  set(utf8_range_ENABLE_INSTALL OFF)
  set(ABSL_ENABLE_INSTALL ON) # gRPC's own export sets refer to abseil's targets (nothing is installed)
  set(ABSL_PROPAGATE_CXX_STD ON)
  set(ABSL_BUILD_TESTING OFF)
  foreach(plugin CSHARP NODE OBJECTIVE_C PHP PYTHON RUBY)
    set(gRPC_BUILD_GRPC_${plugin}_PLUGIN OFF)
  endforeach()
  # Warnings of third-party code are not ours to fix.
  set(CMAKE_COMPILE_WARNING_AS_ERROR OFF)
  # gRPC, protobuf, abseil and BoringSSL debug info is ~2.8 GB of object files and not needed for
  # vehicle-sil tests; keep vehicle-sil itself in Debug while stripping FetchContent gRPC debug info.
  set(CMAKE_C_FLAGS_DEBUG "-g0")
  set(CMAKE_CXX_FLAGS_DEBUG "-g0")
  if(MINGW)
    # BoringSSL without its assembly (it would need NASM): the control server's TLS is not a hot path.
    set(OPENSSL_NO_ASM ON)
  endif()
  FetchContent_Declare(
    grpc
    GIT_REPOSITORY https://github.com/grpc/grpc.git
    GIT_TAG v${VEHICLE_SIL_GRPC_VERSION}
    GIT_SHALLOW TRUE
    # Only what the C++ library and its code generator need (the full tree is several GB).
    GIT_SUBMODULES third_party/abseil-cpp third_party/protobuf third_party/re2 third_party/cares/cares
                   third_party/boringssl-with-bazel third_party/zlib
    GIT_SUBMODULES_RECURSE FALSE
    SYSTEM # its headers are not ours to warn about
    EXCLUDE_FROM_ALL)
  FetchContent_MakeAvailable(grpc)
endfunction()

# Resolves an imported target's file path at configure time without evaluating generator
# expressions. When dll_only is TRUE, reads only IMPORTED_LOCATION* (for SHARED_LIBRARY targets);
# otherwise also checks IMPORTED_IMPLIB* (for deriving sibling bin search directories).
function(_vehicle_sil_imported_target_file target dll_only out_var)
  set(${out_var} "" PARENT_SCOPE)
  if(NOT TARGET "${target}")
    return()
  endif()
  set(_configs "")
  if(NOT "${CMAKE_BUILD_TYPE}" STREQUAL "")
    string(TOUPPER "${CMAKE_BUILD_TYPE}" _bt)
    get_target_property(_mapped "${target}" MAP_IMPORTED_CONFIG_${_bt})
    if(_mapped)
      foreach(_m IN LISTS _mapped)
        string(TOUPPER "${_m}" _mu)
        list(APPEND _configs "${_mu}")
      endforeach()
    endif()
    list(APPEND _configs "${_bt}")
  endif()
  get_target_property(_imp_cfgs "${target}" IMPORTED_CONFIGURATIONS)
  if(_imp_cfgs)
    foreach(_pref IN ITEMS RELEASE RELWITHDEBINFO MINSIZEREL DEBUG NOCONFIG)
      if(_pref IN_LIST _imp_cfgs AND NOT _pref IN_LIST _configs)
        list(APPEND _configs "${_pref}")
      endif()
    endforeach()
    foreach(_c IN LISTS _imp_cfgs)
      string(TOUPPER "${_c}" _cu)
      if(NOT _cu IN_LIST _configs)
        list(APPEND _configs "${_cu}")
      endif()
    endforeach()
  endif()

  set(_props IMPORTED_LOCATION)
  foreach(_c IN LISTS _configs)
    list(APPEND _props "IMPORTED_LOCATION_${_c}")
  endforeach()
  if(NOT dll_only)
    list(APPEND _props IMPORTED_IMPLIB)
    foreach(_c IN LISTS _configs)
      list(APPEND _props "IMPORTED_IMPLIB_${_c}")
    endforeach()
  endif()

  foreach(_prop IN LISTS _props)
    get_target_property(_val "${target}" ${_prop})
    if(_val AND NOT "${_val}" MATCHES "-NOTFOUND$" AND EXISTS "${_val}" AND NOT IS_DIRECTORY "${_val}")
      cmake_path(SET _norm NORMALIZE "${_val}")
      set(${out_var} "${_norm}" PARENT_SCOPE)
      return()
    endif()
  endforeach()
endfunction()

# On Windows non-static builds using shared find_package(gRPC CONFIG), resolves transitive
# non-system PE DLL dependencies ONCE at configure time (via script-mode
# VehicleSilResolveRuntimeDeps.cmake under minimal Windows PATH and explicit toolchain objdump)
# and stores the extra DLLs missing from $<TARGET_RUNTIME_DLLS> in a non-cached GLOBAL PROPERTY.
function(_vehicle_sil_resolve_shared_grpc_runtime_dlls)
  set_property(GLOBAL PROPERTY _VEHICLE_SIL_GRPC_TRANSITIVE_DLLS "")
  if(NOT WIN32 OR VEHICLE_SIL_STATIC)
    return()
  endif()

  set(_queue ${ARGN})
  set(_visited "")
  set(_seed_dlls "")
  set(_seed_names "")
  set(_search_dirs "")
  while(_queue)
    list(POP_FRONT _queue _cur)
    if(NOT TARGET "${_cur}")
      continue()
    endif()
    get_target_property(_alias "${_cur}" ALIASED_TARGET)
    if(_alias)
      set(_cur "${_alias}")
    endif()
    if(_cur IN_LIST _visited)
      continue()
    endif()
    list(APPEND _visited "${_cur}")

    get_target_property(_is_imported "${_cur}" IMPORTED)
    get_target_property(_type "${_cur}" TYPE)
    if(_is_imported)
      if(_type STREQUAL "SHARED_LIBRARY")
        _vehicle_sil_imported_target_file("${_cur}" TRUE _dll_path)
        if(NOT "${_dll_path}" STREQUAL "")
          string(TOLOWER "${_dll_path}" _dll_lower)
          if(_dll_lower MATCHES "\\.dll$")
            cmake_path(GET _dll_path FILENAME _dll_name)
            string(TOLOWER "${_dll_name}" _dll_name_key)
            if(NOT "${_dll_name_key}" IN_LIST _seed_names)
              list(APPEND _seed_names "${_dll_name_key}")
              list(APPEND _seed_dlls "${_dll_path}")
            endif()
            cmake_path(GET _dll_path PARENT_PATH _dll_dir)
            _vehicle_sil_append_existing_dir(_search_dirs "${_dll_dir}")
          endif()
        endif()
      elseif(_type STREQUAL "UNKNOWN_LIBRARY" OR _type STREQUAL "STATIC_LIBRARY")
        _vehicle_sil_imported_target_file("${_cur}" FALSE _lib_path)
        if(NOT "${_lib_path}" STREQUAL "")
          cmake_path(GET _lib_path PARENT_PATH _lib_dir)
          _vehicle_sil_append_existing_dir(_search_dirs "${_lib_dir}/../bin")
          _vehicle_sil_append_existing_dir(_search_dirs "${_lib_dir}")
        endif()
      endif()
    endif()

    foreach(_prop IN ITEMS INTERFACE_LINK_LIBRARIES LINK_LIBRARIES)
      get_target_property(_libs "${_cur}" ${_prop})
      if(_libs)
        foreach(_item IN LISTS _libs)
          set(_cand "${_item}")
          set(_prev "")
          while(NOT _cand STREQUAL _prev)
            set(_prev "${_cand}")
            string(REGEX REPLACE "^\\$<LINK_ONLY:(.+)>$" "\\1" _cand "${_cand}")
            string(REGEX REPLACE "^\\$<BUILD_INTERFACE:(.+)>$" "\\1" _cand "${_cand}")
            string(REGEX REPLACE "^\\$<TARGET_NAME_IF_EXISTS:(.+)>$" "\\1" _cand "${_cand}")
          endwhile()
          if(TARGET "${_cand}" AND NOT "${_cand}" IN_LIST _visited)
            list(APPEND _queue "${_cand}")
          elseif(EXISTS "${_cand}" AND NOT IS_DIRECTORY "${_cand}")
            cmake_path(GET _cand PARENT_PATH _item_dir)
            _vehicle_sil_append_existing_dir(_search_dirs "${_item_dir}/../bin")
            _vehicle_sil_append_existing_dir(_search_dirs "${_item_dir}")
          endif()
        endforeach()
      endif()
    endforeach()
  endwhile()

  # Static gRPC (no SHARED_LIBRARY DLLs in the gRPC/protobuf target closure): nothing to resolve.
  if(NOT _seed_dlls)
    return()
  endif()

  # Append trusted package-prefix and active-toolchain bin directories (never ambient PATH).
  foreach(_pkg_dir_var IN ITEMS gRPC_DIR Protobuf_DIR protobuf_DIR)
    if(DEFINED ${_pkg_dir_var} AND NOT "${${_pkg_dir_var}}" STREQUAL ""
       AND NOT "${${_pkg_dir_var}}" MATCHES "-NOTFOUND$")
      _vehicle_sil_append_existing_dir(_search_dirs "${${_pkg_dir_var}}/../../../bin")
    endif()
  endforeach()
  if(NOT "${CMAKE_SYSROOT}" STREQUAL "")
    _vehicle_sil_append_existing_dir(_search_dirs "${CMAKE_SYSROOT}/bin")
    _vehicle_sil_append_existing_dir(_search_dirs "${CMAKE_SYSROOT}/mingw/bin")
  endif()
  if(NOT "${CMAKE_CXX_COMPILER}" STREQUAL "" AND EXISTS "${CMAKE_CXX_COMPILER}")
    file(REAL_PATH "${CMAKE_CXX_COMPILER}" _compiler_real)
    cmake_path(GET _compiler_real PARENT_PATH _compiler_dir)
    _vehicle_sil_append_existing_dir(_search_dirs "${_compiler_dir}")
    _vehicle_sil_append_existing_dir(_search_dirs "${_compiler_dir}/../bin")
  endif()

  _vehicle_sil_find_toolchain_objdump(_objdump)
  if("${_objdump}" STREQUAL "")
    message(FATAL_ERROR
      "vehicle-sil: cannot resolve transitive runtime DLLs for shared gRPC because target toolchain "
      "objdump was not found (CMAKE_CXX_COMPILER='${CMAKE_CXX_COMPILER}', CMAKE_OBJDUMP='${CMAKE_OBJDUMP}', "
      "CMAKE_SYSROOT='${CMAKE_SYSROOT}')")
  endif()

  _vehicle_sil_minimal_windows_path(_minimal_path)
  set(_tmp_dir "${CMAKE_BINARY_DIR}/CMakeFiles")
  file(MAKE_DIRECTORY "${_tmp_dir}")
  set(_libs_file "${_tmp_dir}/vehicle_sil_grpc_seed_dlls.txt")
  set(_dirs_file "${_tmp_dir}/vehicle_sil_grpc_search_dirs.txt")
  set(_out_file "${_tmp_dir}/vehicle_sil_grpc_runtime_deps.txt")
  list(JOIN _seed_dlls "\n" _libs_text)
  list(JOIN _search_dirs "\n" _dirs_text)
  file(WRITE "${_libs_file}" "${_libs_text}\n")
  file(WRITE "${_dirs_file}" "${_dirs_text}\n")

  execute_process(
    COMMAND "${CMAKE_COMMAND}" -E env "PATH=${_minimal_path}"
            "${CMAKE_COMMAND}"
            -DCMAKE_GET_RUNTIME_DEPENDENCIES_PLATFORM=windows+pe
            -DCMAKE_GET_RUNTIME_DEPENDENCIES_TOOL=objdump
            "-DCMAKE_GET_RUNTIME_DEPENDENCIES_COMMAND=${_objdump}"
            "-DLIBRARIES_FILE=${_libs_file}"
            "-DDIRECTORIES_FILE=${_dirs_file}"
            "-DOUT_FILE=${_out_file}"
            -P "${CMAKE_CURRENT_FUNCTION_LIST_DIR}/VehicleSilResolveRuntimeDeps.cmake"
    RESULT_VARIABLE _rc
    OUTPUT_VARIABLE _out
    ERROR_VARIABLE _err)
  file(REMOVE "${_libs_file}" "${_dirs_file}")
  if(NOT _rc EQUAL 0)
    file(REMOVE "${_out_file}")
    message(FATAL_ERROR
      "vehicle-sil: failed to resolve transitive runtime DLLs for shared gRPC (exit code ${_rc}):\n"
      "${_out}\n${_err}")
  endif()

  file(STRINGS "${_out_file}" _resolved ENCODING UTF-8)
  file(REMOVE "${_out_file}")

  # Keep transitive DLLs not already emitted by $<TARGET_RUNTIME_DLLS> for the imported SHARED targets.
  set(_extra_dlls "")
  set(_extra_names "")
  foreach(_dep IN LISTS _resolved)
    if("${_dep}" STREQUAL "")
      continue()
    endif()
    cmake_path(GET _dep FILENAME _dep_name)
    string(TOLOWER "${_dep_name}" _dep_key)
    if(NOT "${_dep_key}" IN_LIST _seed_names)
      list(APPEND _extra_dlls "${_dep}")
      list(APPEND _extra_names "${_dep_name}")
    endif()
  endforeach()

  set_property(GLOBAL PROPERTY _VEHICLE_SIL_GRPC_TRANSITIVE_DLLS "${_extra_dlls}")
  list(LENGTH _extra_dlls _extra_count)
  if(_extra_count GREATER 0)
    list(JOIN _extra_names ", " _extra_names_str)
    message(STATUS "vehicle-sil: resolved ${_extra_count} transitive shared gRPC runtime DLL(s): ${_extra_names_str}")
  else()
    message(STATUS "vehicle-sil: resolved 0 additional transitive shared gRPC runtime DLL(s)")
  endif()
endfunction()

function(vehicle_sil_require_grpc)
  if(TARGET vehicle_sil::grpcpp)
    return()
  endif()
  set_property(GLOBAL PROPERTY _VEHICLE_SIL_GRPC_TRANSITIVE_DLLS "")
  if(NOT "${VEHICLE_SIL_GRPC_PREFIX}" STREQUAL "")
    if(CMAKE_DISABLE_FIND_PACKAGE_gRPC)
      message(FATAL_ERROR "vehicle-sil: VEHICLE_SIL_GRPC_PREFIX='${VEHICLE_SIL_GRPC_PREFIX}' cannot be combined with "
                          "CMAKE_DISABLE_FIND_PACKAGE_gRPC=ON")
    endif()
    file(REAL_PATH "${VEHICLE_SIL_GRPC_PREFIX}" _vsg_prefix)
    if(NOT IS_DIRECTORY "${_vsg_prefix}")
      message(FATAL_ERROR "vehicle-sil: VEHICLE_SIL_GRPC_PREFIX directory does not exist: ${_vsg_prefix}")
    endif()
    # Local CMAKE_PREFIX_PATH keeps transitive find_dependency() calls inside the prebuilt prefix
    # without disabling system package discovery for unrelated toolchain/system dependencies.
    set(CMAKE_PREFIX_PATH "${_vsg_prefix}")
    set(_vsg_dir_vars gRPC_DIR Protobuf_DIR protobuf_DIR absl_DIR utf8_range_DIR re2_DIR c-ares_DIR)
    # Clear stale cached *_DIR entries pointing outside _vsg_prefix so reconfiguring to another prefix succeeds.
    foreach(_vsg_dir_var IN LISTS _vsg_dir_vars)
      if(DEFINED ${_vsg_dir_var} AND NOT "${${_vsg_dir_var}}" STREQUAL ""
         AND NOT "${${_vsg_dir_var}}" MATCHES "-NOTFOUND$")
        file(REAL_PATH "${${_vsg_dir_var}}" _vsg_dir_real)
        cmake_path(IS_PREFIX _vsg_prefix "${_vsg_dir_real}" NORMALIZE _vsg_in_prefix)
        if(NOT _vsg_in_prefix)
          unset(${_vsg_dir_var} CACHE)
        endif()
      endif()
    endforeach()
    foreach(_vsg_pkg IN ITEMS absl utf8_range Protobuf gRPC)
      find_package(${_vsg_pkg} CONFIG QUIET PATHS "${_vsg_prefix}" NO_DEFAULT_PATH)
    endforeach()
    if(NOT gRPC_FOUND OR NOT TARGET gRPC::grpc++ OR NOT TARGET gRPC::grpc_cpp_plugin
       OR NOT TARGET protobuf::libprotobuf OR NOT TARGET protobuf::protoc)
      message(FATAL_ERROR "vehicle-sil: prebuilt gRPC prefix '${_vsg_prefix}' is incomplete or invalid "
                          "(gRPC_FOUND=${gRPC_FOUND}, gRPC_DIR=${gRPC_DIR}, Protobuf_DIR=${Protobuf_DIR})")
    endif()
    set(_vsg_has_protobuf_dir FALSE)
    foreach(_vsg_dir_var IN LISTS _vsg_dir_vars)
      if(DEFINED ${_vsg_dir_var} AND NOT "${${_vsg_dir_var}}" STREQUAL ""
         AND NOT "${${_vsg_dir_var}}" MATCHES "-NOTFOUND$")
        file(REAL_PATH "${${_vsg_dir_var}}" _vsg_dir_real)
        cmake_path(IS_PREFIX _vsg_prefix "${_vsg_dir_real}" NORMALIZE _vsg_in_prefix)
        if(NOT _vsg_in_prefix)
          message(FATAL_ERROR "vehicle-sil: ${_vsg_dir_var} (${_vsg_dir_real}) resolved outside "
                              "VEHICLE_SIL_GRPC_PREFIX (${_vsg_prefix})")
        endif()
        if(_vsg_dir_var STREQUAL "Protobuf_DIR" OR _vsg_dir_var STREQUAL "protobuf_DIR")
          set(_vsg_has_protobuf_dir TRUE)
        endif()
      endif()
    endforeach()
    if(NOT _vsg_has_protobuf_dir)
      message(FATAL_ERROR "vehicle-sil: Protobuf config did not resolve inside VEHICLE_SIL_GRPC_PREFIX (${_vsg_prefix})")
    endif()
    if(NOT "${gRPC_VERSION}" STREQUAL "${VEHICLE_SIL_GRPC_VERSION}")
      message(FATAL_ERROR "vehicle-sil: gRPC ${gRPC_VERSION} in '${_vsg_prefix}' does not match "
                          "VEHICLE_SIL_GRPC_VERSION=${VEHICLE_SIL_GRPC_VERSION}")
    endif()
    set(_vsg_static_targets gRPC::grpc++ protobuf::libprotobuf)
    if(TARGET gRPC::grpc)
      list(APPEND _vsg_static_targets gRPC::grpc)
    endif()
    foreach(_vsg_tgt IN LISTS _vsg_static_targets)
      get_target_property(_vsg_tgt_type ${_vsg_tgt} TYPE)
      if(NOT _vsg_tgt_type STREQUAL "STATIC_LIBRARY")
        message(FATAL_ERROR "vehicle-sil: ${_vsg_tgt} in '${_vsg_prefix}' must be STATIC_LIBRARY (got ${_vsg_tgt_type})")
      endif()
    endforeach()
    message(STATUS "vehicle-sil: gRPC ${gRPC_VERSION} found in prefix (${gRPC_DIR})")
    add_library(vehicle_sil_grpcpp INTERFACE)
    target_link_libraries(vehicle_sil_grpcpp INTERFACE gRPC::grpc++ protobuf::libprotobuf)
    set(protoc protobuf::protoc)
    set(plugin gRPC::grpc_cpp_plugin)
  else()
    find_package(gRPC CONFIG QUIET)
    if(gRPC_FOUND AND TARGET gRPC::grpc++ AND TARGET gRPC::grpc_cpp_plugin AND TARGET protobuf::protoc)
      set(_grpc_tgt gRPC::grpc++)
      get_target_property(_grpc_alias "${_grpc_tgt}" ALIASED_TARGET)
      if(_grpc_alias)
        set(_grpc_tgt "${_grpc_alias}")
      endif()
      get_target_property(_grpc_type "${_grpc_tgt}" TYPE)
      set(_grpc_shared_dll "")
      if(_grpc_type STREQUAL "SHARED_LIBRARY")
        _vehicle_sil_imported_target_file("${_grpc_tgt}" TRUE _grpc_shared_dll)
        if(WIN32 AND NOT "${_grpc_shared_dll}" STREQUAL "")
          string(TOLOWER "${_grpc_shared_dll}" _grpc_shared_lower)
          if(NOT _grpc_shared_lower MATCHES "\\.dll$")
            set(_grpc_shared_dll "")
          endif()
        endif()
      endif()
      if(_grpc_type STREQUAL "SHARED_LIBRARY" AND NOT "${_grpc_shared_dll}" STREQUAL "")
        message(STATUS "vehicle-sil: gRPC ${gRPC_VERSION} found (${gRPC_DIR}, shared: ${_grpc_shared_dll})")
      else()
        message(STATUS "vehicle-sil: gRPC ${gRPC_VERSION} found (${gRPC_DIR})")
      endif()
      if(WIN32 AND NOT VEHICLE_SIL_STATIC)
        _vehicle_sil_resolve_shared_grpc_runtime_dlls(gRPC::grpc++ protobuf::libprotobuf)
      endif()
      add_library(vehicle_sil_grpcpp INTERFACE)
      target_link_libraries(vehicle_sil_grpcpp INTERFACE gRPC::grpc++ protobuf::libprotobuf)
      set(protoc protobuf::protoc)
      set(plugin gRPC::grpc_cpp_plugin)
    else()
      message(STATUS "vehicle-sil: gRPC not found; building gRPC ${VEHICLE_SIL_GRPC_VERSION} with FetchContent")
      _vehicle_sil_fetch_grpc()
      add_library(vehicle_sil_grpcpp INTERFACE)
      target_link_libraries(vehicle_sil_grpcpp INTERFACE grpc++ libprotobuf)
      set(protoc protoc)
      set(plugin grpc_cpp_plugin)
    endif()
  endif()
  add_library(vehicle_sil::grpcpp ALIAS vehicle_sil_grpcpp)
  set(VEHICLE_SIL_PROTOC "$<TARGET_FILE:${protoc}>" CACHE INTERNAL "")
  set(VEHICLE_SIL_PROTOC_TARGET "${protoc}" CACHE INTERNAL "")
  set(VEHICLE_SIL_GRPC_CPP_PLUGIN "$<TARGET_FILE:${plugin}>" CACHE INTERNAL "")
  set(VEHICLE_SIL_GRPC_CPP_PLUGIN_TARGET "${plugin}" CACHE INTERNAL "")
endfunction()

# vehicle_sil_add_grpc_proto(<target> ROOT <dir> PROTOS <file.proto>...)
# Generates the C++ messages and gRPC services of the .proto files (paths relative to ROOT, which
# is also the import root) into the build tree and builds them as the static library <target>.
function(vehicle_sil_add_grpc_proto target)
  cmake_parse_arguments(ARG "" "ROOT" "PROTOS" ${ARGN})
  vehicle_sil_require_grpc()
  set(out "${CMAKE_CURRENT_BINARY_DIR}/${target}_gen")
  file(MAKE_DIRECTORY "${out}")
  set(sources)
  foreach(proto IN LISTS ARG_PROTOS)
    string(REGEX REPLACE "\\.proto$" "" stem "${proto}")
    set(generated "${out}/${stem}.pb.cc" "${out}/${stem}.pb.h" "${out}/${stem}.grpc.pb.cc" "${out}/${stem}.grpc.pb.h")
    add_custom_command(
      OUTPUT ${generated}
      COMMAND "${VEHICLE_SIL_PROTOC}" "--proto_path=${ARG_ROOT}" "--cpp_out=${out}" "--grpc_out=${out}"
              "--plugin=protoc-gen-grpc=${VEHICLE_SIL_GRPC_CPP_PLUGIN}" "${ARG_ROOT}/${proto}"
      DEPENDS "${ARG_ROOT}/${proto}" ${VEHICLE_SIL_PROTOC_TARGET} ${VEHICLE_SIL_GRPC_CPP_PLUGIN_TARGET}
      COMMENT "Generating C++ for ${proto}"
      VERBATIM)
    list(APPEND sources ${generated})
  endforeach()
  add_library(${target} STATIC ${sources})
  target_include_directories(${target} SYSTEM PUBLIC $<BUILD_INTERFACE:${out}>)
  target_link_libraries(${target} PUBLIC vehicle_sil::grpcpp)
  target_compile_features(${target} PUBLIC cxx_std_20)
endfunction()

# vehicle_sil_add_python_grpc_stubs(<target>
#   OUT <dir>
#   PYTHON_VAR <var>
#   [PYTHONPATH <dir>]
#   [DEPENDS <dep>...]
#   [BYPRODUCTS <file>...]
#   [ALL])
#
# Finds Python 3.11+ with grpc and grpc_tools (using <var> if already set, else
# VEHICLE_SIL_CONTROL_PYTHON, else vehicle_sil_find_python()), generates the Python Control API
# stubs into <dir> at build time, and defines custom target <target>. Sets <var> to the Python
# executable (or "" if none was found, leaving <target> undefined and setting <var>_REASON and
# <var>_TRIED).
function(vehicle_sil_add_python_grpc_stubs target)
  cmake_parse_arguments(ARG "ALL" "OUT;PYTHON_VAR;PYTHONPATH" "DEPENDS;BYPRODUCTS" ${ARGN})
  if(NOT ARG_OUT)
    message(FATAL_ERROR "vehicle_sil_add_python_grpc_stubs(${target}): OUT is required")
  endif()
  if(NOT ARG_PYTHON_VAR)
    message(FATAL_ERROR "vehicle_sil_add_python_grpc_stubs(${target}): PYTHON_VAR is required")
  endif()

  get_filename_component(_repo_root "${CMAKE_CURRENT_FUNCTION_LIST_DIR}/.." ABSOLUTE)
  set(_pythonpath "${ARG_PYTHONPATH}")
  if(_pythonpath STREQUAL "")
    set(_pythonpath "${_repo_root}/python")
  endif()

  set(_python "")
  set(_tried "")
  if(NOT "${${ARG_PYTHON_VAR}}" STREQUAL "")
    set(_python "${${ARG_PYTHON_VAR}}")
  elseif(NOT "${VEHICLE_SIL_CONTROL_PYTHON}" STREQUAL "")
    set(_python "${VEHICLE_SIL_CONTROL_PYTHON}")
  else()
    vehicle_sil_find_python(_python grpc grpc_tools)
    set(_tried "${_python_TRIED}")
  endif()
  vehicle_sil_python_can_import(_ok "${_python}" grpc grpc_tools)
  if(NOT _ok)
    set(${ARG_PYTHON_VAR} "" PARENT_SCOPE)
    set(${ARG_PYTHON_VAR}_REASON "${_ok_REASON}" PARENT_SCOPE)
    set(${ARG_PYTHON_VAR}_TRIED "${_tried}" PARENT_SCOPE)
    return()
  endif()

  set(_pb2 "${ARG_OUT}/vehicle_sil/control/v1/control_pb2.py")
  set(_grpc_pb2 "${ARG_OUT}/vehicle_sil/control/v1/control_pb2_grpc.py")
  set(_byproducts "${_grpc_pb2}" ${ARG_BYPRODUCTS})
  list(REMOVE_DUPLICATES _byproducts)

  set(_file_deps
    "${_repo_root}/proto/vehicle_sil/control/v1/control.proto"
    "${_repo_root}/python/vehicle_sil_control/generate.py")
  set(_target_deps)
  foreach(_dep IN LISTS ARG_DEPENDS)
    if(TARGET "${_dep}")
      list(APPEND _target_deps "${_dep}")
    else()
      list(APPEND _file_deps "${_dep}")
    endif()
  endforeach()

  add_custom_command(
    OUTPUT "${_pb2}"
    BYPRODUCTS ${_byproducts}
    COMMAND ${CMAKE_COMMAND} -E env "PYTHONPATH=${_pythonpath}"
            "${_python}" -m vehicle_sil_control.generate
            --proto-root "${_repo_root}/proto" --out "${ARG_OUT}"
    DEPENDS ${_file_deps}
    COMMENT "Generating Python Control API stubs (${target})"
    VERBATIM)
  set(_all_flag)
  if(ARG_ALL)
    set(_all_flag ALL)
  endif()
  add_custom_target(${target} ${_all_flag} DEPENDS "${_pb2}")
  if(_target_deps)
    add_dependencies(${target} ${_target_deps})
  endif()

  set(${ARG_PYTHON_VAR} "${_python}" PARENT_SCOPE)
  set(${ARG_PYTHON_VAR}_REASON "" PARENT_SCOPE)
  set(${ARG_PYTHON_VAR}_TRIED "${_tried}" PARENT_SCOPE)
endfunction()
