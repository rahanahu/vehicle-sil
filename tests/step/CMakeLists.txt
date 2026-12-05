# vehicle_sil::step: the host with members that are not CAN, the step driver and the real-time
# driver (on a clock the test moves). Links only vehicle_sil::step, so building it checks that the
# library needs neither CAN nor SIL Kit.
vehicle_sil_add_harness_tests(vehicle_sil_step_tests
  PREFIX step LABELS unit step TIMEOUT 60 BATCHABLE
  SOURCES test_step_host.cpp
  LINK vehicle_sil::step)

# vehicle_sil::step includes no SIL Kit header, also through the vehicle-sil headers it includes.
add_test(NAME step.boundary
         COMMAND ${CMAKE_COMMAND} -DDIR=${PROJECT_SOURCE_DIR}/libs/step
                 -P ${PROJECT_SOURCE_DIR}/cmake/VehicleSilCheckNoSilKit.cmake)
set_tests_properties(step.boundary PROPERTIES LABELS "unit;step" TIMEOUT 60)

# Core may use SIL Kit, but neither core nor its step driver owns a bus protocol.
set(_bus_headers "vehicle_sil/can/,vehicle_sil/can_silkit/,vehicle_sil/can_bridge/,vehicle_sil/lin/,vehicle_sil/lin_silkit/,vehicle_sil/j1939/,vehicle_sil/eth/,vehicle_sil/eth_silkit/")
set(_bus_check -DROOT=${PROJECT_SOURCE_DIR} "-DFORBIDDEN_PREFIXES=${_bus_headers}" -DONLY_PREFIXES=ON)
add_test(NAME step.protocol_independence
         COMMAND ${CMAKE_COMMAND} ${_bus_check} -DDIR=libs/core,libs/step
                 -P ${PROJECT_SOURCE_DIR}/cmake/VehicleSilCheckIncludes.cmake)
add_test(NAME step.protocol_check_rejects_a_transitive_bus_include
         COMMAND ${CMAKE_COMMAND} ${_bus_check} -DFILES=tests/step/boundary_fixture/driver.cpp
                 -P ${PROJECT_SOURCE_DIR}/cmake/VehicleSilCheckIncludes.cmake)
set_tests_properties(step.protocol_independence step.protocol_check_rejects_a_transitive_bus_include
                     PROPERTIES LABELS "unit;step" TIMEOUT 60)
set_tests_properties(step.protocol_check_rejects_a_transitive_bus_include PROPERTIES
                     PASS_REGULAR_EXPRESSION "driver\\.cpp: adapter\\.hpp -> vehicle_sil/can/frame\\.hpp")
