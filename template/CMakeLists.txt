# SPDX-License-Identifier: MIT-0
# Your ECUs on vehicle-sil: two ECU executables (engine/, dashboard/), the simulation of the two
# (simulation.yaml) and a scenario for it (scenarios/). README.md has the steps.
#
#   cmake --preset linux             Windows, in the MSYS2 UCRT64 shell: cmake --preset windows
#   cmake --build --preset linux                                         cmake --build --preset windows
#
# The executables go to bin/, where simulation.yaml finds them. The first configure fetches
# vehicle-sil and SIL Kit, and the first build compiles SIL Kit (a few minutes, once).
cmake_minimum_required(VERSION 3.21)
project(my_ecus LANGUAGES C CXX)

# vehicle-sil's own tests build this directory inside vehicle-sil, which is there already.
if(NOT TARGET vehicle_sil::simulation)
  include(FetchContent)
  FetchContent_Declare(
    vehicle_sil
    GIT_REPOSITORY https://github.com/rahanahu/vehicle-sil.git
    # The vehicle-sil release your ECUs are built with. Keep it the same as the version of the
    # tools (vehicle_sil_launch version): change both together.
    GIT_TAG v0.11.0-rc.1
    GIT_SHALLOW TRUE)
  FetchContent_MakeAvailable(vehicle_sil)
endif()

if(PROJECT_IS_TOP_LEVEL)
  set(CMAKE_RUNTIME_OUTPUT_DIRECTORY ${PROJECT_SOURCE_DIR}/bin)
endif()

# One executable per ECU. vehicle_sil_add_ecu() links vehicle_sil::simulation (ecu_main() and the
# J1939/CAN/LIN/Ethernet stack), sets C++20 defaults, and copies runtime DLLs on Windows; pass
# J1939_PARTS to also link vehicle_sil::j1939_parts, or CODECS for typed YAML message headers.
vehicle_sil_add_ecu(engine_ecu SOURCES engine/main.cpp INCLUDE_DIRS ${PROJECT_SOURCE_DIR})
vehicle_sil_add_ecu(dashboard_ecu SOURCES dashboard/main.cpp INCLUDE_DIRS ${PROJECT_SOURCE_DIR})
