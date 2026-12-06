# vehicle_sil_can_log (STATIC) & vehicle_sil_can_log_c (SHARED private C ABI).
#
# Supports both in-tree builds (`add_subdirectory(libs/can_log)` from the repository root) and
# standalone ~2 s builds (`cmake -S libs/can_log -B build/can-log-c`) with zero git submodules,
# zero SIL Kit, and zero gRPC — depending only on `Threads::Threads` and `libs/core/include`
# (`vehicle_sil/core/sim_time.hpp`).
if(CMAKE_SOURCE_DIR STREQUAL CMAKE_CURRENT_SOURCE_DIR)
  cmake_minimum_required(VERSION 3.21)
  project(
    vehicle_sil_can_log
    LANGUAGES CXX)
  option(VEHICLE_SIL_WARNINGS_AS_ERRORS "Treat warnings in vehicle_sil_can_log targets as errors" OFF)
  option(VEHICLE_SIL_STATIC "Link the C++ runtime statically into vehicle_sil_can_log_c" OFF)
  find_package(Threads REQUIRED)
  if(NOT TARGET vehicle_sil::sim_base)
    set(VEHICLE_SIL_CORE_INCLUDE_DIR
        "${CMAKE_CURRENT_SOURCE_DIR}/../core/include"
        CACHE PATH "Directory containing vehicle_sil/core/sim_time.hpp for standalone builds")
    add_library(vehicle_sil_sim_base INTERFACE)
    add_library(vehicle_sil::sim_base ALIAS vehicle_sil_sim_base)
    target_include_directories(vehicle_sil_sim_base INTERFACE "${VEHICLE_SIL_CORE_INCLUDE_DIR}")
    target_compile_features(vehicle_sil_sim_base INTERFACE cxx_std_20)
    target_link_libraries(vehicle_sil_sim_base INTERFACE Threads::Threads)
  endif()
  if(NOT COMMAND vehicle_sil_target_defaults)
    function(vehicle_sil_target_defaults target)
      target_compile_features(${target} PUBLIC cxx_std_20)
      set_target_properties(${target} PROPERTIES CXX_EXTENSIONS OFF)
      if(CMAKE_CXX_COMPILER_ID MATCHES "GNU|Clang")
        target_compile_options(${target} PRIVATE -Wall -Wextra -Wpedantic -Wshadow -Wnon-virtual-dtor -Werror=switch)
        if(VEHICLE_SIL_WARNINGS_AS_ERRORS)
          target_compile_options(${target} PRIVATE -Werror)
        endif()
      endif()
    endfunction()
  endif()
  if(NOT TARGET vehicle_sil::j1939_sniffer)
    set(VEHICLE_SIL_J1939_DIR
        "${CMAKE_CURRENT_SOURCE_DIR}/../j1939"
        CACHE PATH "Directory containing standalone TransferSniffer sources")
    set(VEHICLE_SIL_CAN_INCLUDE_DIR
        "${CMAKE_CURRENT_SOURCE_DIR}/../can/include"
        CACHE PATH "Directory containing header-only vehicle_sil/can/frame.hpp")
    add_library(vehicle_sil_j1939_sniffer STATIC
      "${VEHICLE_SIL_J1939_DIR}/src/transfer_sniffer.cpp"
      "${VEHICLE_SIL_J1939_DIR}/src/types.cpp"
    )
    add_library(vehicle_sil::j1939_sniffer ALIAS vehicle_sil_j1939_sniffer)
    set_target_properties(vehicle_sil_j1939_sniffer PROPERTIES POSITION_INDEPENDENT_CODE ON)
    target_include_directories(vehicle_sil_j1939_sniffer PUBLIC
      "${VEHICLE_SIL_J1939_DIR}/include"
      "${VEHICLE_SIL_CAN_INCLUDE_DIR}")
    target_link_libraries(vehicle_sil_j1939_sniffer PUBLIC vehicle_sil::sim_base)
    vehicle_sil_target_defaults(vehicle_sil_j1939_sniffer)
  endif()
  if(NOT TARGET vehicle_sil::j1939_codec_core)
    add_library(vehicle_sil_j1939_codec_core INTERFACE)
    add_library(vehicle_sil::j1939_codec_core ALIAS vehicle_sil_j1939_codec_core)
    target_include_directories(vehicle_sil_j1939_codec_core INTERFACE
      "${CMAKE_CURRENT_SOURCE_DIR}/../j1939/codec/include"
      "${CMAKE_CURRENT_SOURCE_DIR}/../j1939/include"
      "${CMAKE_CURRENT_SOURCE_DIR}/../can/include")
    target_link_libraries(vehicle_sil_j1939_codec_core INTERFACE vehicle_sil::sim_base)
    target_compile_features(vehicle_sil_j1939_codec_core INTERFACE cxx_std_20)
  endif()
  if(NOT TARGET vehicle_sil::json)
    add_library(vehicle_sil_json INTERFACE)
    add_library(vehicle_sil::json ALIAS vehicle_sil_json)
    target_include_directories(vehicle_sil_json INTERFACE "${CMAKE_CURRENT_SOURCE_DIR}/../json/include")
    target_compile_features(vehicle_sil_json INTERFACE cxx_std_20)
  endif()
  if(NOT TARGET vehicle_sil::can_codec)
    add_subdirectory("${CMAKE_CURRENT_SOURCE_DIR}/../can_codec" "${CMAKE_CURRENT_BINARY_DIR}/can_codec")
  endif()
endif()

add_library(vehicle_sil_can_log STATIC
  src/can_log.cpp
)
add_library(vehicle_sil::can_log ALIAS vehicle_sil_can_log)
target_include_directories(vehicle_sil_can_log PUBLIC $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/include>)
# Simulation time (sim_time.hpp) and Threads::Threads; no SIL Kit.
target_link_libraries(vehicle_sil_can_log PUBLIC vehicle_sil::sim_base)
set_target_properties(vehicle_sil_can_log PROPERTIES POSITION_INDEPENDENT_CODE ON)
vehicle_sil_target_defaults(vehicle_sil_can_log)

# J1939 1-message=1-row trace reconstruction engine built on vehicle_sil::can_log and
# vehicle_sil::j1939_sniffer (TransferSniffer only; no j1939::Network, no can::Port, no SIL Kit).
add_library(vehicle_sil_can_log_j1939 STATIC
  src/j1939_messages.cpp
)
add_library(vehicle_sil::can_log_j1939 ALIAS vehicle_sil_can_log_j1939)
target_include_directories(vehicle_sil_can_log_j1939 PUBLIC $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/include>)
target_link_libraries(vehicle_sil_can_log_j1939 PUBLIC vehicle_sil::can_log vehicle_sil_j1939_sniffer)
set_target_properties(vehicle_sil_can_log_j1939 PROPERTIES POSITION_INDEPENDENT_CODE ON)
vehicle_sil_target_defaults(vehicle_sil_can_log_j1939)

# Explicitly SHARED even when BUILD_SHARED_LIBS=OFF / VEHICLE_SIL_STATIC=ON so Python ctypes can
# dlopen / LoadLibraryW the private C ABI directly without gRPC or subprocesses.
add_library(vehicle_sil_can_log_c SHARED
  src/c_api.cpp
  src/codec_c_api.cpp
)
add_library(vehicle_sil::can_log_c ALIAS vehicle_sil_can_log_c)
target_compile_definitions(vehicle_sil_can_log_c PRIVATE VEHICLE_SIL_CAN_LOG_C_BUILD=1)
target_include_directories(vehicle_sil_can_log_c PUBLIC $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/include>)
target_link_libraries(vehicle_sil_can_log_c PRIVATE vehicle_sil::can_log vehicle_sil::can_log_j1939 vehicle_sil::can_codec)
vehicle_sil_target_defaults(vehicle_sil_can_log_c)
set_target_properties(vehicle_sil_can_log_c PROPERTIES DEBUG_POSTFIX "")
if(WIN32)
  set_target_properties(vehicle_sil_can_log_c PROPERTIES PREFIX "")
endif()
if(CMAKE_CXX_COMPILER_ID MATCHES "GNU|Clang")
  set_target_properties(vehicle_sil_can_log_c PROPERTIES
    C_VISIBILITY_PRESET hidden
    CXX_VISIBILITY_PRESET hidden
    VISIBILITY_INLINES_HIDDEN ON)
  if(NOT APPLE)
    target_link_options(vehicle_sil_can_log_c PRIVATE
      -Wl,--exclude-libs,ALL
      $<$<CONFIG:Release,MinSizeRel>:-Wl,--strip-debug>)
    if(NOT WIN32)
      target_link_options(vehicle_sil_can_log_c PRIVATE
        "-Wl,--version-script,${CMAKE_CURRENT_SOURCE_DIR}/src/c_api.ver")
      set_property(TARGET vehicle_sil_can_log_c APPEND PROPERTY
        LINK_DEPENDS "${CMAKE_CURRENT_SOURCE_DIR}/src/c_api.ver")
    endif()
  endif()
endif()
if(VEHICLE_SIL_STATIC)
  if(MINGW)
    # Never pass bare `-static` when linking a Windows DLL: place static C++/winpthread archives in
    # target_link_libraries AFTER vehicle_sil::can_log so GNU ld's left-to-right scan resolves all
    # pthread references from libwinpthread.a instead of libwinpthread-1.dll, then restore `-Bdynamic`
    # so Windows system import libraries link cleanly.
    if(CMAKE_CXX_COMPILER_ID STREQUAL "GNU" OR "stdc++" IN_LIST CMAKE_CXX_IMPLICIT_LINK_LIBRARIES)
      target_link_options(vehicle_sil_can_log_c PRIVATE -static-libgcc -static-libstdc++)
      target_link_libraries(vehicle_sil_can_log_c PRIVATE
        -Wl,-Bstatic,--start-group -lstdc++ -lwinpthread -Wl,--end-group,-Bdynamic)
    elseif(CMAKE_CXX_COMPILER_ID STREQUAL "Clang")
      target_link_libraries(vehicle_sil_can_log_c PRIVATE
        -Wl,-Bstatic,--start-group -lc++ -lunwind -lwinpthread -Wl,--end-group,-Bdynamic)
    endif()
  elseif(CMAKE_CXX_COMPILER_ID MATCHES "GNU|Clang" AND NOT APPLE)
    target_link_options(vehicle_sil_can_log_c PRIVATE -static-libstdc++ -static-libgcc)
  endif()
endif()
if(COMMAND vehicle_sil_copy_runtime_dlls)
  vehicle_sil_copy_runtime_dlls(vehicle_sil_can_log_c)
endif()
