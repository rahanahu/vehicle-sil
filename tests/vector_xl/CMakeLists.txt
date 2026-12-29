# Vector XL bridge tests. They run on every platform: the XL backend logic
# (bridges/vector-xl/src/xl_driver.cpp) is linked with the TEST-ONLY fake in fake_xl/, which
# implements the internal driver interface bridges/vector-xl/src/xl_backend.hpp, instead of
# the implementation that calls Vector's library.
set(_bridge_dir "${PROJECT_SOURCE_DIR}/bridges/vector-xl")
set(_diagnostic_dir "${PROJECT_SOURCE_DIR}/examples/diagnostic")

# The production XL backend logic plus the fake backend and its test control API.
add_library(vehicle_sil_vector_xl_on_fake STATIC fake_xl/fake_xl_driver.cpp)
target_include_directories(vehicle_sil_vector_xl_on_fake PUBLIC ${CMAKE_CURRENT_SOURCE_DIR}/fake_xl ${_bridge_dir}/src PRIVATE ${PROJECT_SOURCE_DIR}/tests/ethernet_bridge)
target_link_libraries(vehicle_sil_vector_xl_on_fake
  PUBLIC vehicle_sil::vector_xl_bridge_core
  PRIVATE vehicle_sil_vector_xl_logic)
vehicle_sil_target_defaults(vehicle_sil_vector_xl_on_fake)

# The production bridge executable, linked against the fake driver.
add_executable(vehicle_sil_vector_xl_bridge_on_fake ${_bridge_dir}/app/main.cpp)
target_link_libraries(vehicle_sil_vector_xl_bridge_on_fake PRIVATE vehicle_sil_vector_xl_on_fake vehicle_sil::bridge_runtime vehicle_sil::core vehicle_sil_cli)
vehicle_sil_target_defaults(vehicle_sil_vector_xl_bridge_on_fake)
vehicle_sil_copy_runtime_dlls(vehicle_sil_vector_xl_bridge_on_fake)

# The direct diagnostic runner, compiled once and shared by the fake-backed executable and tests.
add_library(vehicle_sil_diagnostic_xl_runner OBJECT
  ${_diagnostic_dir}/diagnostic_xl_runner.cpp
)
target_include_directories(vehicle_sil_diagnostic_xl_runner PUBLIC ${_diagnostic_dir})
target_link_libraries(vehicle_sil_diagnostic_xl_runner PUBLIC
  vehicle_sil::vector_xl_bridge_core
  vehicle_sil::can_external
  vehicle_sil::can
  vehicle_sil::step
  vehicle_sil_cli)
vehicle_sil_target_defaults(vehicle_sil_diagnostic_xl_runner)

# The production direct diagnostic executable, linked against the fake XL driver.
add_executable(vehicle_sil_diagnostic_xl_on_fake
  ${_diagnostic_dir}/xl_main.cpp
)
target_include_directories(vehicle_sil_diagnostic_xl_on_fake PRIVATE ${_diagnostic_dir})
target_link_libraries(vehicle_sil_diagnostic_xl_on_fake PRIVATE
  vehicle_sil_diagnostic_xl_runner
  vehicle_sil_vector_xl_on_fake
  vehicle_sil::can_external
  vehicle_sil::can
  vehicle_sil::step
  vehicle_sil_cli)
vehicle_sil_target_defaults(vehicle_sil_diagnostic_xl_on_fake)
vehicle_sil_copy_runtime_dlls(vehicle_sil_diagnostic_xl_on_fake)

# The fake external port and the frame matrix of tests/can_bridge, which these tests use too.
set(_can_bridge_tests "${PROJECT_SOURCE_DIR}/tests/can_bridge")

# In-process tests, one CTest test per case (each in its own process).
vehicle_sil_add_harness_tests(vehicle_sil_vector_xl_tests
  PREFIX vector_xl LABELS vector_xl unit TIMEOUT 60 BATCHABLE TSAN_BATCHABLE
  NO_TSAN_BATCH_SOURCES
    test_bridge_silkit.cpp
    test_diagnostic_xl.cpp
    test_xl_port.cpp
  SOURCES
    test_bridge_options.cpp
    test_bridge_silkit.cpp
    test_diagnostic_xl.cpp
    test_xl_port.cpp
  LINK
    vehicle_sil_diagnostic_xl_runner
    vehicle_sil_vector_xl_on_fake
    vehicle_sil::can_external
    vehicle_sil::can
    vehicle_sil::step
    vehicle_sil::core
    vehicle_sil_cli)
target_include_directories(vehicle_sil_vector_xl_tests PRIVATE ${_can_bridge_tests} ${_diagnostic_dir})

# Synthetic-SDK CMake discovery & cache-reconfigure regression test (runs on every platform,
# requires zero real Vector XL SDK files).
_vehicle_sil_scaled_ctest_timeout(_vector_xl_cmake_timeout 120)
add_test(NAME vector_xl.cmake_discovery
         COMMAND ${CMAKE_COMMAND}
                 "-DMODULE=${PROJECT_SOURCE_DIR}/cmake/VehicleSilVectorXL.cmake"
                 "-DGENERATOR=${CMAKE_GENERATOR}"
                 "-DMAKE_PROGRAM=${CMAKE_MAKE_PROGRAM}"
                 "-DWORK_DIR=${CMAKE_CURRENT_BINARY_DIR}/cmake_discovery_test"
                 -P "${CMAKE_CURRENT_SOURCE_DIR}/test_vector_xl_cmake.cmake")
set_tests_properties(vector_xl.cmake_discovery PROPERTIES
  LABELS "vector_xl;unit"
  TIMEOUT ${_vector_xl_cmake_timeout})

# Process level tests of the bridge executable.
add_executable(vehicle_sil_vector_xl_it_peer xl_bridge_it_peer.cpp)
target_link_libraries(vehicle_sil_vector_xl_it_peer PRIVATE vehicle_sil::core vehicle_sil_cli)
target_include_directories(vehicle_sil_vector_xl_it_peer PRIVATE ${_can_bridge_tests})
vehicle_sil_target_defaults(vehicle_sil_vector_xl_it_peer)
vehicle_sil_copy_runtime_dlls(vehicle_sil_vector_xl_it_peer)

add_executable(vehicle_sil_vector_xl_it_launcher xl_bridge_it_launcher.cpp)
target_link_libraries(vehicle_sil_vector_xl_it_launcher PRIVATE vehicle_sil_test_process)
vehicle_sil_target_defaults(vehicle_sil_vector_xl_it_launcher)
add_dependencies(vehicle_sil_vector_xl_it_launcher
  sil-kit-registry vehicle_sil_vector_xl_bridge_on_fake vehicle_sil_vector_xl_it_peer)

vehicle_sil_add_scenario_tests(vehicle_sil_vector_xl_it_launcher
  PREFIX vector_xl.integration LABELS vector_xl integration TIMEOUT 120
  WORK_DIR ${CMAKE_CURRENT_BINARY_DIR}/integration
  SCENARIOS
    bad-channel
    bad-usage
    describe
    device-lost
    device-shared
    echo-roundtrip
    echo-roundtrip-physical
    expect-xl
    list-channels
    list-channels-json
    no-answers
    no-driver
    no-registry
    stop-request
  ARGS --registry $<TARGET_FILE:sil-kit-registry>
       --bridge $<TARGET_FILE:vehicle_sil_vector_xl_bridge_on_fake>
       --peer $<TARGET_FILE:vehicle_sil_vector_xl_it_peer>
       --timeout-ms 60000)

# Process-level tests of the direct diagnostic executable linked against the fake XL driver.
add_executable(vehicle_sil_diagnostic_xl_it_launcher diagnostic_xl_it_launcher.cpp)
target_link_libraries(vehicle_sil_diagnostic_xl_it_launcher PRIVATE vehicle_sil_test_process)
vehicle_sil_target_defaults(vehicle_sil_diagnostic_xl_it_launcher)
add_dependencies(vehicle_sil_diagnostic_xl_it_launcher vehicle_sil_diagnostic_xl_on_fake)

vehicle_sil_add_scenario_tests(vehicle_sil_diagnostic_xl_it_launcher
  PREFIX vector_xl.diagnostic_integration LABELS vector_xl integration TIMEOUT 120
  WORK_DIR ${CMAKE_CURRENT_BINARY_DIR}/diagnostic_integration
  SCENARIOS
    bad-usage
    channel-mismatch
    device-lost
    monitor-unavailable
    no-driver
    ready-and-stop
    stdin-eof-stop
  ARGS --diagnostic-xl $<TARGET_FILE:vehicle_sil_diagnostic_xl_on_fake>
       --timeout-ms 60000)
