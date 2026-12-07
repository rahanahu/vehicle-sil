// SPDX-License-Identifier: MIT
//
// Unit, error-path, Q8 conflict, J1939 TP, and multi-threaded TSan tests for the
// `vsl_can_codec_*` C ABI v5 exported by `vehicle_sil_can_log_c`.
#include "test_harness.hpp"
#include "vehicle_sil/can_log/c_api.h"

#include <array>
#include <atomic>
#include <cstdint>
#include <cstring>
#include <string>
#include <string_view>
#include <thread>
#include <vector>

namespace {

struct CodecStringGuard
{
    char* ptr = nullptr;
    ~CodecStringGuard() { vsl_can_codec_string_free(ptr); }
    [[nodiscard]] std::string_view sv() const noexcept { return ptr ? std::string_view(ptr) : std::string_view{}; }
};

struct CodecRegistryGuard
{
    vsl_can_codec_registry* ptr = nullptr;
    ~CodecRegistryGuard() { vsl_can_codec_registry_destroy(ptr); }
};

constexpr std::string_view kRawAndJ1939Json = R"json({
  "schema_version": 1,
  "source_name": "engine.yaml",
  "messages": [
    {
      "name": "RawSensor",
      "kind": "raw",
      "can_id": 256,
      "extended": false,
      "length": 8,
      "signals": [
        {
          "name": "inv_temp",
          "start_bit": 0,
          "length": 16,
          "byte_order": "little",
          "signed": false,
          "kind": "numeric",
          "scale": -0.5,
          "offset": 100.0,
          "raw_min": "0",
          "raw_max": "400",
          "unit": "C"
        },
        {
          "name": "big_u48",
          "start_bit": 16,
          "length": 48,
          "byte_order": "little",
          "signed": false,
          "kind": "numeric",
          "scale": 1.0,
          "offset": 0.0,
          "raw_min": "0",
          "raw_max": "281474976710655"
        }
      ]
    },
    {
      "name": "TpTelemetry",
      "kind": "j1939",
      "pgn": 65226,
      "sa": 33,
      "length": 12,
      "signals": [
        {
          "name": "head_byte",
          "start_bit": 0,
          "length": 8,
          "byte_order": "little",
          "signed": false,
          "kind": "numeric",
          "scale": 1.0,
          "offset": 0.0,
          "raw_min": "0",
          "raw_max": "250"
        },
        {
          "name": "tail_word",
          "start_bit": 80,
          "length": 16,
          "byte_order": "little",
          "signed": false,
          "kind": "numeric",
          "scale": 0.125,
          "offset": 0.0,
          "raw_min": "0",
          "raw_max": "64000",
          "unit": "rpm"
        }
      ]
    }
  ]
})json";

constexpr std::string_view kWildcardConflictJson = R"json({
  "schema_version": 1,
  "source_name": "override.yaml",
  "messages": [
    {
      "name": "TpWildcard",
      "kind": "j1939",
      "pgn": 65226,
      "length": 12,
      "signals": []
    }
  ]
})json";

} // namespace

TEST_CASE(codec_c_api_version_is_v5_or_newer)
{
    CHECK(vsl_can_log_c_abi_version() >= 5u);
    CHECK_EQ(vsl_can_log_c_abi_version(), VSL_CAN_LOG_C_ABI_VERSION);
}

TEST_CASE(codec_c_api_lifecycle_and_invalid_args)
{
    vsl_can_codec_registry_destroy(nullptr);
    vsl_can_codec_string_free(nullptr);

    CHECK_EQ(vsl_can_codec_registry_create(nullptr), VSL_CAN_CODEC_ERR_INVALID_ARG);
    CHECK(std::strlen(vsl_can_codec_last_error()) > 0);
    CHECK(std::string_view(vsl_can_codec_last_error_json()).empty());

    CodecRegistryGuard reg;
    CHECK_EQ(vsl_can_codec_registry_create(&reg.ptr), VSL_CAN_CODEC_OK);
    CHECK(reg.ptr != nullptr);
    CHECK(std::string_view(vsl_can_codec_last_error()).empty());

    CodecStringGuard out;
    CHECK_EQ(vsl_can_codec_registry_register_json(nullptr, "CAN1", nullptr, "a.json", "{}", 2, &out.ptr),
             VSL_CAN_CODEC_ERR_INVALID_ARG);
    CHECK_EQ(vsl_can_codec_registry_register_json(reg.ptr, "", nullptr, "a.json", "{}", 2, &out.ptr),
             VSL_CAN_CODEC_ERR_INVALID_ARG);
    CHECK_EQ(vsl_can_codec_registry_register_json(reg.ptr, "CAN1", nullptr, "", "{}", 2, &out.ptr),
             VSL_CAN_CODEC_ERR_INVALID_ARG);
    CHECK_EQ(vsl_can_codec_registry_register_json(reg.ptr, "CAN1", nullptr, "a.json", "not json", 8, &out.ptr),
             VSL_CAN_CODEC_ERR_INVALID_SCHEMA);

    CHECK_EQ(vsl_can_codec_registry_unregister(reg.ptr, ""), VSL_CAN_CODEC_ERR_INVALID_ARG);
    CHECK_EQ(vsl_can_codec_registry_unregister(reg.ptr, "missing"), VSL_CAN_CODEC_ERR_NOT_FOUND);

    CHECK_EQ(vsl_can_codec_registry_clear(reg.ptr, "", &out.ptr), VSL_CAN_CODEC_ERR_INVALID_ARG);
    CHECK_EQ(vsl_can_codec_registry_list_json(reg.ptr, "", &out.ptr), VSL_CAN_CODEC_ERR_INVALID_ARG);
    CHECK_EQ(vsl_can_codec_registry_list_json(reg.ptr, nullptr, nullptr), VSL_CAN_CODEC_ERR_INVALID_ARG);

    CHECK_EQ(vsl_can_codec_registry_decode_raw_json(reg.ptr, "CAN1", 0x800u, 0, 0, nullptr, 0, &out.ptr),
             VSL_CAN_CODEC_ERR_INVALID_ARG);
    CHECK_EQ(vsl_can_codec_registry_decode_raw_json(reg.ptr, "CAN1", 0x100u, 2, 0, nullptr, 0, &out.ptr),
             VSL_CAN_CODEC_ERR_INVALID_ARG);
    CHECK_EQ(vsl_can_codec_registry_decode_raw_json(reg.ptr, "CAN1", 0x100u, 0, 0, nullptr, 1, &out.ptr),
             VSL_CAN_CODEC_ERR_INVALID_ARG);

    CHECK_EQ(vsl_can_codec_registry_decode_j1939_json(reg.ptr, "CAN1", 1, 0x40000u, 0, 0, 0,
                                                      VSL_CAN_J1939_TRANSPORT_SINGLE, VSL_CAN_J1939_STATUS_COMPLETE, 0,
                                                      0, nullptr, 0, &out.ptr),
             VSL_CAN_CODEC_ERR_INVALID_ARG);
    CHECK_EQ(vsl_can_codec_registry_decode_j1939_json(reg.ptr, "CAN1", 1, 0xF004u, 0, 0, 0, 99,
                                                      VSL_CAN_J1939_STATUS_COMPLETE, 0, 0, nullptr, 0, &out.ptr),
             VSL_CAN_CODEC_ERR_INVALID_ARG);
    CHECK_EQ(vsl_can_codec_registry_decode_j1939_json(reg.ptr, "CAN1", 1, 0xF004u, 0, 0, 0,
                                                      VSL_CAN_J1939_TRANSPORT_SINGLE, 99, 0, 0, nullptr, 0, &out.ptr),
             VSL_CAN_CODEC_ERR_INVALID_ARG);
}

TEST_CASE(codec_c_api_register_conflict_list_unregister_clear)
{
    CodecRegistryGuard reg;
    CHECK_EQ(vsl_can_codec_registry_create(&reg.ptr), VSL_CAN_CODEC_OK);

    CodecStringGuard summary1;
    CHECK_EQ(vsl_can_codec_registry_register_json(reg.ptr, "CAN1", "src-eng", "engine.yaml", kRawAndJ1939Json.data(),
                                                  kRawAndJ1939Json.size(), &summary1.ptr),
             VSL_CAN_CODEC_OK);
    CHECK(summary1.sv().find("\"id\":\"src-eng\"") != std::string_view::npos);
    CHECK(summary1.sv().find("\"network\":\"CAN1\"") != std::string_view::npos);
    CHECK(summary1.sv().find("\"filename\":\"engine.yaml\"") != std::string_view::npos);
    CHECK(summary1.sv().find("\"message_count\":2") != std::string_view::npos);
    CHECK(summary1.sv().find("\"raw_count\":1") != std::string_view::npos);
    CHECK(summary1.sv().find("\"j1939_count\":1") != std::string_view::npos);

    // Duplicate source_id -> ERR_INVALID_ARG (not a Q8 overlap conflict).
    CodecStringGuard dup_out;
    CHECK_EQ(vsl_can_codec_registry_register_json(reg.ptr, "CAN2", "src-eng", "other.yaml",
                                                  kWildcardConflictJson.data(), kWildcardConflictJson.size(),
                                                  &dup_out.ptr),
             VSL_CAN_CODEC_ERR_INVALID_ARG);
    CHECK(dup_out.ptr == nullptr);
    CHECK(std::string_view(vsl_can_codec_last_error_json()).empty());

    // Same PGN on different bus CAN2 succeeds (Q7).
    CodecStringGuard summary2;
    CHECK_EQ(vsl_can_codec_registry_register_json(reg.ptr, "CAN2", nullptr, "override.yaml",
                                                  kWildcardConflictJson.data(), kWildcardConflictJson.size(),
                                                  &summary2.ptr),
             VSL_CAN_CODEC_OK);
    CHECK(summary2.sv().find("\"network\":\"CAN2\"") != std::string_view::npos);

    // Wildcard SA on CAN1 conflicts with sa=33 on CAN1 (Q8).
    CodecStringGuard conflict_out;
    CHECK_EQ(vsl_can_codec_registry_register_json(reg.ptr, "CAN1", "src-bad", "override.yaml",
                                                  kWildcardConflictJson.data(), kWildcardConflictJson.size(),
                                                  &conflict_out.ptr),
             VSL_CAN_CODEC_ERR_CONFLICT);
    CHECK(conflict_out.ptr == nullptr);
    const std::string_view err_msg(vsl_can_codec_last_error());
    const std::string_view err_json(vsl_can_codec_last_error_json());
    CHECK(err_msg.find("engine.yaml") != std::string_view::npos);
    CHECK(err_msg.find("override.yaml") != std::string_view::npos);
    CHECK(err_msg.find("TpTelemetry") != std::string_view::npos);
    CHECK(err_msg.find("TpWildcard") != std::string_view::npos);
    CHECK(err_json.find("\"conflicts\":[") != std::string_view::npos);
    CHECK(err_json.find("\"existing_file\":\"engine.yaml\"") != std::string_view::npos);
    CHECK(err_json.find("\"incoming_file\":\"override.yaml\"") != std::string_view::npos);
    CHECK(err_json.find("\"existing_definition\":\"TpTelemetry\"") != std::string_view::npos);
    CHECK(err_json.find("\"incoming_definition\":\"TpWildcard\"") != std::string_view::npos);

    // List all vs filtered by network.
    CodecStringGuard list_all;
    CHECK_EQ(vsl_can_codec_registry_list_json(reg.ptr, nullptr, &list_all.ptr), VSL_CAN_CODEC_OK);
    CHECK(list_all.sv().find("\"items\":[") != std::string_view::npos);
    CHECK(list_all.sv().find("\"src-eng\"") != std::string_view::npos);
    CHECK(list_all.sv().find("\"CAN2\"") != std::string_view::npos);

    CodecStringGuard list_can1;
    CHECK_EQ(vsl_can_codec_registry_list_json(reg.ptr, "CAN1", &list_can1.ptr), VSL_CAN_CODEC_OK);
    CHECK(list_can1.sv().find("\"src-eng\"") != std::string_view::npos);
    CHECK(list_can1.sv().find("\"CAN2\"") == std::string_view::npos);

    // Unregister src-eng, then clear remaining CAN2.
    CHECK_EQ(vsl_can_codec_registry_unregister(reg.ptr, "src-eng"), VSL_CAN_CODEC_OK);
    CHECK_EQ(vsl_can_codec_registry_unregister(reg.ptr, "src-eng"), VSL_CAN_CODEC_ERR_NOT_FOUND);

    CodecStringGuard cleared;
    CHECK_EQ(vsl_can_codec_registry_clear(reg.ptr, "CAN2", &cleared.ptr), VSL_CAN_CODEC_OK);
    CHECK(cleared.sv().find("\"removed_ids\":[\"") != std::string_view::npos);

    CodecStringGuard list_empty;
    CHECK_EQ(vsl_can_codec_registry_list_json(reg.ptr, nullptr, &list_empty.ptr), VSL_CAN_CODEC_OK);
    CHECK(list_empty.sv() == "{\"items\":[]}");
}

TEST_CASE(codec_c_api_decode_raw_and_j1939_tp)
{
    CodecRegistryGuard reg;
    CHECK_EQ(vsl_can_codec_registry_create(&reg.ptr), VSL_CAN_CODEC_OK);
    CHECK_EQ(vsl_can_codec_registry_register_json(reg.ptr, "CAN1", "s1", "engine.yaml", kRawAndJ1939Json.data(),
                                                  kRawAndJ1939Json.size(), nullptr),
             VSL_CAN_CODEC_OK);

    // Raw decode with negative scale: raw=200 (0x00C8) -> 200 * (-0.5) + 100.0 = 0.0
    const std::array<uint8_t, 8> raw_bytes{0xC8, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00};
    CodecStringGuard raw_out;
    CHECK_EQ(vsl_can_codec_registry_decode_raw_json(reg.ptr, "CAN1", 256u, 0, 0, raw_bytes.data(), raw_bytes.size(),
                                                    &raw_out.ptr),
             VSL_CAN_CODEC_OK);
    CHECK(raw_out.sv().find("\"status\":\"decoded\"") != std::string_view::npos);
    CHECK(raw_out.sv().find("\"name\":\"inv_temp\"") != std::string_view::npos);
    CHECK(raw_out.sv().find("\"raw\":\"200\"") != std::string_view::npos);
    CHECK(raw_out.sv().find("\"physical\":0") != std::string_view::npos);

    // Extended vs standard distinction: extended=1 on 256 must NOT match standard 256.
    CodecStringGuard ext_out;
    CHECK_EQ(vsl_can_codec_registry_decode_raw_json(reg.ptr, "CAN1", 256u, 1, 0, raw_bytes.data(), raw_bytes.size(),
                                                    &ext_out.ptr),
             VSL_CAN_CODEC_OK);
    CHECK(ext_out.sv().find("\"status\":\"unmatched\"") != std::string_view::npos);

    // RTR frame -> rtr_frame with empty signals.
    CodecStringGuard rtr_out;
    CHECK_EQ(vsl_can_codec_registry_decode_raw_json(reg.ptr, "CAN1", 256u, 0, 1, nullptr, 0, &rtr_out.ptr),
             VSL_CAN_CODEC_OK);
    CHECK(rtr_out.sv().find("\"status\":\"rtr_frame\"") != std::string_view::npos);
    CHECK(rtr_out.sv().find("\"signals\":[]") != std::string_view::npos);

    // Complete 12-byte J1939 TP decode (tail_word at byte 10..11 = 0x03E8 = 1000 -> 125.0 rpm).
    const std::array<uint8_t, 12> tp_bytes{0x2A, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xE8, 0x03};
    CodecStringGuard tp_out;
    CHECK_EQ(vsl_can_codec_registry_decode_j1939_json(reg.ptr, "CAN1", 1, 65226u, 33u, 0, 0,
                                                      VSL_CAN_J1939_TRANSPORT_BAM, VSL_CAN_J1939_STATUS_COMPLETE, 1,
                                                      12u, tp_bytes.data(), tp_bytes.size(), &tp_out.ptr),
             VSL_CAN_CODEC_OK);
    CHECK(tp_out.sv().find("\"status\":\"decoded\"") != std::string_view::npos);
    CHECK(tp_out.sv().find("\"name\":\"tail_word\"") != std::string_view::npos);
    CHECK(tp_out.sv().find("\"raw\":\"1000\"") != std::string_view::npos);
    CHECK(tp_out.sv().find("\"physical\":125") != std::string_view::npos);

    // Non-complete J1939 TP -> transfer_incomplete with empty signals (Q3).
    CodecStringGuard inc_out;
    CHECK_EQ(vsl_can_codec_registry_decode_j1939_json(reg.ptr, "CAN1", 1, 65226u, 33u, 0, 0,
                                                      VSL_CAN_J1939_TRANSPORT_BAM, VSL_CAN_J1939_STATUS_IN_PROGRESS, 1,
                                                      12u, nullptr, 0, &inc_out.ptr),
             VSL_CAN_CODEC_OK);
    CHECK(inc_out.sv().find("\"status\":\"transfer_incomplete\"") != std::string_view::npos);
    CHECK(inc_out.sv().find("\"transfer_status\":\"in_progress\"") != std::string_view::npos);
    CHECK(inc_out.sv().find("\"signals\":[]") != std::string_view::npos);
}

TEST_CASE(codec_c_api_multithreaded_concurrent_access)
{
    CodecRegistryGuard reg;
    CHECK_EQ(vsl_can_codec_registry_create(&reg.ptr), VSL_CAN_CODEC_OK);
    CHECK_EQ(vsl_can_codec_registry_register_json(reg.ptr, "CAN1", "static-1", "engine.yaml", kRawAndJ1939Json.data(),
                                                  kRawAndJ1939Json.size(), nullptr),
             VSL_CAN_CODEC_OK);

    std::atomic<bool> failed{false};
    std::vector<std::thread> threads;

    for (int r = 0; r < 4; ++r)
    {
        threads.emplace_back([&reg, &failed]() {
            const std::array<uint8_t, 8> raw_bytes{0x10, 0x00, 0, 0, 0, 0, 0, 0};
            const std::array<uint8_t, 12> tp_bytes{0x05, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x10, 0x00};
            for (int i = 0; i < 150; ++i)
            {
                CodecStringGuard out1;
                if (vsl_can_codec_registry_decode_raw_json(reg.ptr, "CAN1", 256u, 0, 0, raw_bytes.data(),
                                                           raw_bytes.size(), &out1.ptr) != VSL_CAN_CODEC_OK)
                {
                    failed.store(true);
                    return;
                }
                CodecStringGuard out2;
                if (vsl_can_codec_registry_decode_j1939_json(reg.ptr, "CAN1", 1, 65226u, 33u, 0, 0,
                                                             VSL_CAN_J1939_TRANSPORT_BAM, VSL_CAN_J1939_STATUS_COMPLETE,
                                                             1, 12u, tp_bytes.data(), tp_bytes.size(), &out2.ptr) !=
                    VSL_CAN_CODEC_OK)
                {
                    failed.store(true);
                    return;
                }
                CodecStringGuard out3;
                if (vsl_can_codec_registry_list_json(reg.ptr, nullptr, &out3.ptr) != VSL_CAN_CODEC_OK)
                {
                    failed.store(true);
                    return;
                }
            }
        });
    }

    for (int w = 0; w < 2; ++w)
    {
        threads.emplace_back([&reg, &failed, w]() {
            const std::string net = "DYN_" + std::to_string(w);
            for (int i = 0; i < 40; ++i)
            {
                const std::string sid = net + "_" + std::to_string(i);
                CodecStringGuard sum;
                if (vsl_can_codec_registry_register_json(reg.ptr, net.c_str(), sid.c_str(), "dyn.yaml",
                                                         kWildcardConflictJson.data(), kWildcardConflictJson.size(),
                                                         &sum.ptr) != VSL_CAN_CODEC_OK)
                {
                    failed.store(true);
                    return;
                }
                if (vsl_can_codec_registry_unregister(reg.ptr, sid.c_str()) != VSL_CAN_CODEC_OK)
                {
                    failed.store(true);
                    return;
                }
            }
        });
    }

    for (auto& t : threads)
    {
        t.join();
    }
    CHECK(!failed.load());
}
