# vehicle_sil_can_codec (STATIC) - runtime CAN & J1939 signal decoder, canonical JSON loader,
# and bus-scoped registry with Q8 conflict detection.
#
# Supports both in-tree builds (`add_subdirectory(libs/can_codec)` from the repository root) and
# standalone ~1 s builds (`cmake -S libs/can_codec -B build/can-codec`) with zero git submodules,
# zero SIL Kit, zero rapidyaml, zero gRPC, and zero j1939::Network dependencies.
if(CMAKE_SOURCE_DIR STREQUAL CMAKE_CURRENT_SOURCE_DIR)
  cmake_minimum_required(VERSION 3.21)
  project(
    vehicle_sil_can_codec
    LANGUAGES CXX)
  option(VEHICLE_SIL_WARNINGS_AS_ERRORS "Treat warnings in vehicle_sil_can_codec targets as errors" OFF)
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
endif()

add_library(vehicle_sil_can_codec STATIC
  src/conflict.cpp
  src/dbc_decimal.cpp
  src/dbc_lexer.cpp
  src/dbc_parser.cpp
  src/decoder.cpp
  src/json_format.cpp
  src/registry.cpp
  src/schema.cpp
  src/schema_signal.cpp
)
add_library(vehicle_sil::can_codec ALIAS vehicle_sil_can_codec)
set_target_properties(vehicle_sil_can_codec PROPERTIES
  EXPORT_NAME can_codec
  POSITION_INDEPENDENT_CODE ON)
target_include_directories(vehicle_sil_can_codec PUBLIC $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/include>)
target_link_libraries(vehicle_sil_can_codec PUBLIC vehicle_sil::j1939_codec_core vehicle_sil::json)
vehicle_sil_target_defaults(vehicle_sil_can_codec)
