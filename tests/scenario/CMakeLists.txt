# vehicle_sil_scenario: the boundary of the library, and its unit tests (the test names keep the prefix
# launch.: the executable links the scenario and the configuration, without the launcher's library, core and SIL Kit).
if(NOT TARGET vehicle_sil::scenario)
  return()
endif()

vehicle_sil_add_harness_tests(vehicle_sil_scenario_tests
  REGISTRATION launch.registration.vehicle_sil_scenario_tests
  PREFIX launch LABELS unit launch scenario TIMEOUT 60 BATCHABLE TSAN_BATCHABLE
  SOURCES
    scenario_test_support.cpp
    test_can_log.cpp
    test_derived_manifest.cpp
    test_scenario_after_steps.cpp
    test_scenario_any.cpp
    test_scenario_availability.cpp
    test_scenario_can.cpp
    test_scenario_cases_inspect.cpp
    test_scenario_conditional_set.cpp
    test_scenario_conditions.cpp
    test_scenario_core.cpp
    test_scenario_cycle_observation.cpp
    test_scenario_dither.cpp
    test_scenario_expect_beside.cpp
    test_scenario_first_step.cpp
    test_scenario_line.cpp
    test_scenario_lookahead.cpp
    test_scenario_motion_scan.cpp
    test_scenario_parallel_conflict.cpp
    test_scenario_parallel_engine.cpp
    test_scenario_parallel_reader.cpp
    test_scenario_params_variants.cpp
    test_scenario_peer_actions.cpp
    test_scenario_peer_lifecycle.cpp
    test_scenario_repeat.cpp
    test_scenario_timeline_peer_lifecycle.cpp
    test_scenario_templates.cpp
    test_scenario_transitions.cpp
    test_scenario_waves.cpp
    test_scenario_yaml_contract.cpp
  LINK vehicle_sil::scenario vehicle_sil::config
       vehicle_sil::process # transitive test utilities
       vehicle_sil::signal) # the shapes of a scenario (test_scenario_line.cpp: scenario_shapes.hpp)
target_include_directories(vehicle_sil_scenario_tests PRIVATE ${CMAKE_CURRENT_SOURCE_DIR}
                           ${PROJECT_SOURCE_DIR}/tests/config)

# The scenario is pure: it includes no SIL Kit header and, of the core headers, only those of
# vehicle_sil::sim_base, directly or through the headers it includes. The library does not link
# core, so the link cannot show this: a header of core that needs no SIL Kit is found and compiles.
add_test(NAME scenario.no_silkit_boundary
         COMMAND ${CMAKE_COMMAND} -DDIR=${PROJECT_SOURCE_DIR}/libs/scenario
                 -P ${PROJECT_SOURCE_DIR}/cmake/VehicleSilCheckNoSilKit.cmake)
# ... and no header of the processes (child_process.hpp, process.hpp: vehicle_sil::config links
# vehicle_sil::process, so the link cannot show it) and no header of the launcher's library and the runner, which
# depend on it.
add_test(NAME scenario.includes_no_runtime
         COMMAND ${CMAKE_COMMAND} -DROOT=${PROJECT_SOURCE_DIR} -DDIR=libs/scenario
                 -DFORBIDDEN_PREFIXES=vehicle_sil/launch/,vehicle_sil/runner/
                 -P ${PROJECT_SOURCE_DIR}/cmake/VehicleSilCheckIncludes.cmake)
# The check itself must reject a directory that reaches them, and name the chain.
add_test(NAME scenario.include_check_rejects_a_forbidden_include
         COMMAND ${CMAKE_COMMAND} -DROOT=${CMAKE_CURRENT_SOURCE_DIR}/include_fixtures -DDIR=libs/scenario
                 -DFORBIDDEN_PREFIXES=vehicle_sil/launch/,vehicle_sil/runner/
                 -P ${PROJECT_SOURCE_DIR}/cmake/VehicleSilCheckIncludes.cmake)
set_tests_properties(scenario.no_silkit_boundary scenario.includes_no_runtime
                     scenario.include_check_rejects_a_forbidden_include PROPERTIES LABELS "unit;scenario" TIMEOUT 60)
set_tests_properties(scenario.include_check_rejects_a_forbidden_include PROPERTIES
                     PASS_REGULAR_EXPRESSION "uses_launch\\.cpp: vehicle_sil/launch/anything\\.hpp.*uses_launch\\.cpp: vehicle_sil/runner/anything\\.hpp.*uses_launch\\.cpp: vehicle_sil/process/process\\.hpp"
                     FAIL_REGULAR_EXPRESSION "clean\\.hpp:")
