# Example: consuming vehicle-sil from another CMake project with FetchContent.
#
#   cmake -S . -B build -G Ninja -DCMAKE_BUILD_TYPE=Release
#   cmake --build build
#   ./build/vehicle_sil_consumer
#
# SIL Kit comes in as a git submodule of vehicle-sil; FetchContent initialises it
# recursively, so nothing else has to be configured here.
cmake_minimum_required(VERSION 3.21)
project(vehicle_sil_fetchcontent_consumer LANGUAGES C CXX)

include(FetchContent)

set(VEHICLE_SIL_GIT_REPOSITORY "https://github.com/rahanahu/vehicle-sil.git"
    CACHE STRING "vehicle-sil git repository")
# Pin a release tag (kept in sync with the tools version) or a full commit hash.
# Override with -DVEHICLE_SIL_GIT_TAG=<tag-or-commit>.
set(VEHICLE_SIL_GIT_TAG "v0.11.0-rc.1" CACHE STRING "vehicle-sil release tag or commit to use")

FetchContent_Declare(
  vehicle_sil
  GIT_REPOSITORY ${VEHICLE_SIL_GIT_REPOSITORY}
  GIT_TAG ${VEHICLE_SIL_GIT_TAG})
FetchContent_MakeAvailable(vehicle_sil)

# Typed J1939 messages generated from YAML at build time (needs Python 3.11+ with PyYAML).
vehicle_sil_add_j1939_codec(consumer_messages consumer_messages.yaml)

add_executable(vehicle_sil_consumer main.cpp)
# Link only what is needed: vehicle_sil::simulation brings the ECU interface, the J1939 stack, the
# CAN base, the SIL Kit port and vehicle_sil::core with it; the J1939 parts are targets of their own.
target_link_libraries(vehicle_sil_consumer PRIVATE vehicle_sil::simulation consumer_messages vehicle_sil::j1939_monitor)
# Windows only: copies SilKit.dll next to the executable.
vehicle_sil_copy_runtime_dlls(vehicle_sil_consumer)
