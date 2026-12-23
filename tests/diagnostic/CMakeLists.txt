# Tests of the shared diagnostic example core (examples/diagnostic/diagnostic_core.hpp),
# the SIL executable (vehicle_sil_diagnostic), and include boundary checks.
set(_diagnostic_dir "${PROJECT_SOURCE_DIR}/examples/diagnostic")

vehicle_sil_add_harness_tests(vehicle_sil_diagnostic_tests
  PREFIX diagnostic LABELS diagnostic unit TIMEOUT 120
  SOURCES
    test_diagnostic_core.cpp
  LINK vehicle_sil::simulation vehicle_sil::testkit vehicle_sil::can)
target_include_directories(vehicle_sil_diagnostic_tests PRIVATE ${_diagnostic_dir})

# Boundary check 1: shared core and SIL entrypoint include no SIL Kit headers and no Vector XL / bridge headers.
_vehicle_sil_scaled_ctest_timeout(_diag_boundary_timeout 60)
add_test(NAME diagnostic.sil_no_vector_xl_boundary
         COMMAND ${CMAKE_COMMAND}
                 -DROOT=${PROJECT_SOURCE_DIR}
                 -DFILES=examples/diagnostic/diagnostic_core.hpp,examples/diagnostic/main.cpp
                 -DFORBIDDEN_PREFIXES=vehicle_sil/vector_xl/,vxlapi,vehicle_sil/can_bridge/,vehicle_sil/bridge_runtime/
                 -P ${PROJECT_SOURCE_DIR}/cmake/VehicleSilCheckIncludes.cmake)
set_tests_properties(diagnostic.sil_no_vector_xl_boundary PROPERTIES
  LABELS "diagnostic;unit"
  TIMEOUT ${_diag_boundary_timeout})

# Boundary check 2: direct XL entrypoint includes no SIL Kit runtime, ecu_main, Peer, run_bridge, or fake_xl.
add_test(NAME diagnostic.xl_no_silkit_runtime_boundary
         COMMAND ${CMAKE_COMMAND}
                 -DROOT=${PROJECT_SOURCE_DIR}
                 -DFILES=examples/diagnostic/diagnostic_xl_runner.hpp,examples/diagnostic/diagnostic_xl_runner.cpp,examples/diagnostic/xl_main.cpp
                 -DONLY_PREFIXES=ON
                 -DFORBIDDEN_PREFIXES=vehicle_sil/simulation/,vehicle_sil/peer/,vehicle_sil/ecu/,vehicle_sil/bridge_runtime/run_bridge,vehicle_sil/core/participant_runtime,fake_xl
                 -P ${PROJECT_SOURCE_DIR}/cmake/VehicleSilCheckIncludes.cmake)
set_tests_properties(diagnostic.xl_no_silkit_runtime_boundary PROPERTIES
  LABELS "diagnostic;unit"
  TIMEOUT ${_diag_boundary_timeout})

# Process-level tests of vehicle_sil_diagnostic (--describe, --local, and real SIL Kit path).
if(TARGET vehicle_sil_diagnostic)
  add_executable(vehicle_sil_diagnostic_sil_launcher diagnostic_sil_launcher.cpp)
  target_include_directories(vehicle_sil_diagnostic_sil_launcher PRIVATE ${_diagnostic_dir})
  target_link_libraries(vehicle_sil_diagnostic_sil_launcher PRIVATE
    vehicle_sil_test_process
    vehicle_sil::simulation
    vehicle_sil::json)
  vehicle_sil_target_defaults(vehicle_sil_diagnostic_sil_launcher)
  add_dependencies(vehicle_sil_diagnostic_sil_launcher
    sil-kit-registry vehicle_sil_sim_controller vehicle_sil_diagnostic)

  vehicle_sil_add_scenario_tests(vehicle_sil_diagnostic_sil_launcher
    PREFIX diagnostic.sil LABELS diagnostic integration TIMEOUT 120
    WORK_DIR ${CMAKE_CURRENT_BINARY_DIR}/sil
    SCENARIOS
      describe
      local
      silkit-roundtrip
    ARGS --registry $<TARGET_FILE:sil-kit-registry>
         --controller $<TARGET_FILE:vehicle_sil_sim_controller>
         --diagnostic $<TARGET_FILE:vehicle_sil_diagnostic>
         --timeout-ms 60000)
endif()
