# Diagnostic example: one shared diagnostic client with two thin entrypoints.
#
#   vehicle_sil_diagnostic     SIL executable (ecu_main, Ecu::can, on_step). Built everywhere,
#                              zero dependency on Vector XL or vxlapi.
#   vehicle_sil_diagnostic_xl  Direct Vector XL executable (no SIL Kit participant, Registry, or
#                              virtual clock). Built only on Windows when the Vector XL SDK is
#                              detected (vehicle_sil::vector_xl). Tests link the same sources
#                              with the test-only fake XL driver in tests/vector_xl.

add_executable(vehicle_sil_diagnostic main.cpp diagnostic_core.hpp)
target_include_directories(vehicle_sil_diagnostic PRIVATE ${CMAKE_CURRENT_SOURCE_DIR})
target_link_libraries(vehicle_sil_diagnostic PRIVATE vehicle_sil::simulation)
vehicle_sil_target_defaults(vehicle_sil_diagnostic)
vehicle_sil_copy_runtime_dlls(vehicle_sil_diagnostic)

if(TARGET vehicle_sil::vector_xl)
  include(VehicleSilVectorXL)
  add_executable(vehicle_sil_diagnostic_xl
    xl_main.cpp
    diagnostic_xl_runner.cpp
    diagnostic_xl_runner.hpp
    diagnostic_core.hpp
  )
  target_include_directories(vehicle_sil_diagnostic_xl PRIVATE ${CMAKE_CURRENT_SOURCE_DIR})
  target_link_libraries(vehicle_sil_diagnostic_xl PRIVATE
    vehicle_sil::vector_xl
    vehicle_sil::can_external
    vehicle_sil::can
    vehicle_sil::step
    vehicle_sil_cli)
  vehicle_sil_target_defaults(vehicle_sil_diagnostic_xl)
  vehicle_sil_copy_runtime_dlls(vehicle_sil_diagnostic_xl)
  vehicle_sil_stage_vector_xl_dll(vehicle_sil_diagnostic_xl)
endif()
