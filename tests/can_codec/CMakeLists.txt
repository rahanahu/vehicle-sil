# vehicle_sil::can_codec: strict RFC 8259 JSON reader, canonical definition schema validation,
# bus-scoped registry with Q8 conflict detection, runtime CAN & J1939 TP signal decoding,
# thread safety, and layer boundary checks (zero SIL Kit, rapidyaml, gRPC, or j1939::Network).
vehicle_sil_add_harness_tests(vehicle_sil_can_codec_tests
  PREFIX can_codec LABELS unit can_codec TIMEOUT 60 BATCHABLE TSAN_BATCHABLE
  SOURCES
    test_json_reader.cpp
    test_can_codec_schema.cpp
    test_can_codec_registry.cpp
    test_can_codec_decode.cpp
    test_can_codec_dbc.cpp
  LINK vehicle_sil::can_codec)
target_compile_definitions(vehicle_sil_can_codec_tests PRIVATE
  VEHICLE_SIL_DBC_CORPUS_PATH="${PROJECT_SOURCE_DIR}/tests/can_codec/corpus_dbc.json")

# vehicle_sil::can_codec includes no SIL Kit header and of core's headers only vehicle_sil::sim_base.
add_test(NAME can_codec.no_silkit_boundary
         COMMAND ${CMAKE_COMMAND} -DDIR=${PROJECT_SOURCE_DIR}/libs/can_codec
                 -P ${PROJECT_SOURCE_DIR}/cmake/VehicleSilCheckNoSilKit.cmake)

# vehicle_sil::can_codec must stay independent of upper layers, can_log, rapidyaml, and j1939 engine.
add_test(NAME can_codec.includes_no_upper_layers
         COMMAND ${CMAKE_COMMAND} -DROOT=${PROJECT_SOURCE_DIR}
                 -DDIR=libs/can_codec
                 -DFORBIDDEN_PREFIXES=vehicle_sil/can_log/,vehicle_sil/scenario/,vehicle_sil/config/,vehicle_sil/control/,vehicle_sil/control_grpc/,vehicle_sil/launch/,vehicle_sil/runner/,vehicle_sil/process/,vehicle_sil/ecu/,vehicle_sil/step/,vehicle_sil/j1939/network.hpp,vehicle_sil/j1939/listener.hpp,vehicle_sil/j1939/observer.hpp,vehicle_sil/j1939/toolbox.hpp,vehicle_sil/j1939/transfer_sniffer.hpp,vehicle_sil/j1939/codec_node.hpp,vehicle_sil/can/port.hpp,ryml
                 -P ${PROJECT_SOURCE_DIR}/cmake/VehicleSilCheckIncludes.cmake)

set_tests_properties(can_codec.no_silkit_boundary can_codec.includes_no_upper_layers
                     PROPERTIES LABELS "unit;can_codec" TIMEOUT 60)
