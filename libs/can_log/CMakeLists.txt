# vehicle_sil_can_log (library) - byte-budgeted binary chunked CAN recording ring buffer
# (CanRingLog), .canlog v1 binary codec, OS-handle-pinned offline reader (CanLogFileReader), and
# Bloom/SA query, bucket, stats, and diff engines. Pure library (depends only on
# vehicle_sil::sim_base and the C++20/OS standard libraries: no scenario, no config, no control,
# no SIL Kit, no gRPC, no Python).
add_library(vehicle_sil_can_log STATIC
  src/can_log.cpp
)
add_library(vehicle_sil::can_log ALIAS vehicle_sil_can_log)
target_include_directories(vehicle_sil_can_log PUBLIC $<BUILD_INTERFACE:${CMAKE_CURRENT_SOURCE_DIR}/include>)
# Simulation time (sim_time.hpp) and Threads::Threads; no SIL Kit.
target_link_libraries(vehicle_sil_can_log PUBLIC vehicle_sil::sim_base)
vehicle_sil_target_defaults(vehicle_sil_can_log)
