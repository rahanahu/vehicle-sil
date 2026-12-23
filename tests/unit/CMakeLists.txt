# Unit tests: command line, and the factor on the tests' upper bounds of waiting.
vehicle_sil_add_harness_tests(vehicle_sil_unit_tests
  PREFIX unit LABELS unit TIMEOUT 60 BATCHABLE TSAN_BATCHABLE
  SOURCES
    test_cli_args.cpp
    test_cli_console.cpp
    test_timeout_scale.cpp
  LINK vehicle_sil_cli)

add_test(NAME unit.timeout_scale_cmake
         COMMAND ${CMAKE_COMMAND} -DHELPER=${PROJECT_SOURCE_DIR}/cmake/VehicleSilTestHelpers.cmake
                 -P ${CMAKE_CURRENT_SOURCE_DIR}/test_timeout_scale_cmake.cmake)
_vehicle_sil_scaled_ctest_timeout(_unit_check_timeout 60)
set_tests_properties(unit.timeout_scale_cmake PROPERTIES LABELS "unit" TIMEOUT ${_unit_check_timeout})

add_test(NAME unit.dependencies_patch_cmake
         COMMAND ${CMAKE_COMMAND} -DDEPS=${PROJECT_SOURCE_DIR}/cmake/VehicleSilDependencies.cmake
                 -DWORK_DIR=${CMAKE_CURRENT_BINARY_DIR}/test_dependencies_patch
                 -DGENERATOR=${CMAKE_GENERATOR}
                 -P ${CMAKE_CURRENT_SOURCE_DIR}/test_dependencies_patch_cmake.cmake)
set_tests_properties(unit.dependencies_patch_cmake PROPERTIES LABELS "unit" TIMEOUT ${_unit_check_timeout})

if(VEHICLE_SIL_J1939_CODEGEN_PYTHON)
  add_test(NAME unit.timeout_scale_python
           COMMAND "${VEHICLE_SIL_J1939_CODEGEN_PYTHON}" -B "${CMAKE_CURRENT_SOURCE_DIR}/test_timeout_scale.py")
  set_tests_properties(unit.timeout_scale_python PROPERTIES LABELS "unit;python" TIMEOUT ${_unit_check_timeout})
endif()
