# vehicle_sil_launch: checks a simulation configuration against the ecu_main executables in it
# (vehicle_sil_launch check <file>) and runs it (run <file>). Needs vehicle_sil::launch (rapidyaml).
if(NOT TARGET vehicle_sil::launch)
  return()
endif()
# Pure CLI subcommand definitions, help text, option scanning, and CLI/--request conversion.
# Kept in tools/launch (outside libs/launch) and linked by in-process unit tests in tests/launch.
add_library(vehicle_sil_launch_cli STATIC
  can_log_cli.cpp
  cli_spec.cpp
  cli_request.cpp)
target_include_directories(vehicle_sil_launch_cli PUBLIC ${CMAKE_CURRENT_SOURCE_DIR})
target_link_libraries(vehicle_sil_launch_cli PUBLIC vehicle_sil::launch vehicle_sil_cli PRIVATE vehicle_sil::process)
vehicle_sil_target_defaults(vehicle_sil_launch_cli)

add_executable(vehicle_sil_launch main.cpp)
target_link_libraries(vehicle_sil_launch PRIVATE vehicle_sil_launch_cli vehicle_sil::launch vehicle_sil::process vehicle_sil_cli)
# end_process_at_once() writes the profiling trace before std::_Exit, which runs no atexit (docs/internals/trace.md).
target_link_libraries(vehicle_sil_launch PRIVATE vehicle_sil::trace)
# run --control: the Control Server (gRPC) is in vehicle_sil::launch, which makes it for the run; the
# tool only knows whether the build has it (the usage error without it, the features of `version`).
# Only with VEHICLE_SIL_BUILD_CONTROL_SERVER.
if(TARGET vehicle_sil::control_grpc)
  target_compile_definitions(vehicle_sil_launch PRIVATE VEHICLE_SIL_LAUNCH_CONTROL_SERVER)
endif()
vehicle_sil_target_defaults(vehicle_sil_launch)
vehicle_sil_copy_runtime_dlls(vehicle_sil_launch)
