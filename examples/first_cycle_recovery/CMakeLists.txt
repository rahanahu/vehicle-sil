# Two minimal ECUs demonstrating how to verify the first active sample after CAN communication
# recovery (docs/scenario.md):
#   - Known recovery time: fixed virtual-time expect (scenarios/known_recovery_fixed_time.yaml)
#   - Variable recovery time: wait_until + --timeline + check_first_active_sample.py
foreach(ecu IN ITEMS sender receiver)
  add_executable(vehicle_sil_recovery_${ecu}_ecu ${ecu}/main.cpp)
  target_link_libraries(vehicle_sil_recovery_${ecu}_ecu PRIVATE vehicle_sil::simulation)
  set_target_properties(vehicle_sil_recovery_${ecu}_ecu PROPERTIES RUNTIME_OUTPUT_DIRECTORY
                                                                   ${CMAKE_CURRENT_BINARY_DIR}/${ecu})
  vehicle_sil_target_defaults(vehicle_sil_recovery_${ecu}_ecu)
  vehicle_sil_copy_runtime_dlls(vehicle_sil_recovery_${ecu}_ecu)
endforeach()

configure_file(simulation.yaml simulation.yaml COPYONLY)
configure_file(scenarios/antipattern_wait_until_and_within.yaml
               scenarios/antipattern_wait_until_and_within.yaml COPYONLY)
configure_file(scenarios/known_recovery_fixed_time.yaml
               scenarios/known_recovery_fixed_time.yaml COPYONLY)
configure_file(scenarios/variable_recovery_wait.yaml
               scenarios/variable_recovery_wait.yaml COPYONLY)
configure_file(check_first_active_sample.py check_first_active_sample.py COPYONLY)
