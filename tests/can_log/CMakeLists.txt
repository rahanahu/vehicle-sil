# vehicle_sil::can_log: standalone .canlog v1 binary codec, CanRingLog, OS-handle-pinned
# CanLogFileReader lifetime and identity, and layer boundary checks. Links only
# vehicle_sil::can_log (no scenario, config, control, process, SIL Kit, gRPC, or rapidyaml).
vehicle_sil_add_harness_tests(vehicle_sil_can_log_tests
  PREFIX can_log LABELS unit can_log TIMEOUT 60 BATCHABLE TSAN_BATCHABLE
  SOURCES test_can_log_lifetime.cpp
  LINK vehicle_sil::can_log)

# vehicle_sil::can_log includes no SIL Kit header and of core's headers only vehicle_sil::sim_base.
add_test(NAME can_log.no_silkit_boundary
         COMMAND ${CMAKE_COMMAND} -DDIR=${PROJECT_SOURCE_DIR}/libs/can_log
                 -P ${PROJECT_SOURCE_DIR}/cmake/VehicleSilCheckNoSilKit.cmake)
# ... and depends on no upper or sibling protocol/runtime layer (scenario, config, control, gRPC,
# launch, runner, process, ecu, can, j1939).
add_test(NAME can_log.includes_no_upper_layers
         COMMAND ${CMAKE_COMMAND} -DROOT=${PROJECT_SOURCE_DIR} -DDIR=libs/can_log
                 -DFORBIDDEN_PREFIXES=vehicle_sil/scenario/,vehicle_sil/config/,vehicle_sil/control/,vehicle_sil/control_grpc/,vehicle_sil/launch/,vehicle_sil/runner/,vehicle_sil/process/,vehicle_sil/ecu/,vehicle_sil/can/,vehicle_sil/j1939/
                 -P ${PROJECT_SOURCE_DIR}/cmake/VehicleSilCheckIncludes.cmake)
set_tests_properties(can_log.no_silkit_boundary can_log.includes_no_upper_layers
                     PROPERTIES LABELS "unit;can_log" TIMEOUT 60)
