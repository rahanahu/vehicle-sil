// SPDX-License-Identifier: MIT
//
// Unit tests for CodecRegistry: bus-scoped isolation (Q7), exhaustive Q8 conflict matrix,
// transactional rollback, lifecycle APIs, and multi-threaded read/write safety (TSan).
#include "test_harness.hpp"
#include "vehicle_sil/can_codec/can_codec.hpp"
#include "vehicle_sil/json/json_reader.hpp"

#include <atomic>
#include <cstdint>
#include <string>
#include <thread>
#include <vector>

using namespace vehicle_sil::can_codec;
using vehicle_sil::json::parse_json;

namespace {

std::string wrap_messages(const std::string& messages_json)
{
    return std::string(R"({"schema_version": 1, "messages": [)") + messages_json + "]}";
}

} // namespace

TEST_CASE(registry_bus_isolation_and_kind_coexistence)
{
    CodecRegistry reg;
    const std::string raw_std = wrap_messages(
        R"({"name": "Std100", "kind": "raw", "can_id": 256, "extended": false, "length": 8, "signals": []})");
    const std::string raw_ext = wrap_messages(
        R"({"name": "Ext100", "kind": "raw", "can_id": 256, "extended": true, "length": 8, "signals": []})");
    const std::string j1939_pgn = wrap_messages(
        R"({"name": "PgnFF10", "kind": "j1939", "pgn": 65296, "length": 8, "signals": []})");

    // Raw std, Raw ext (same numeric ID), and J1939 coexist on CAN1.
    const auto r1 = reg.register_json("CAN1", "", "std.dbc", raw_std);
    const auto r2 = reg.register_json("CAN1", "", "ext.dbc", raw_ext);
    const auto r3 = reg.register_json("CAN1", "", "j1939.yaml", j1939_pgn);
    CHECK(r1.ok && r2.ok && r3.ok);
    CHECK(!r1.source->id.empty() && r1.source->id != r2.source->id);

    // Same definitions coexist on CAN2 (Q7 bus isolation).
    const auto r4 = reg.register_json("CAN2", "can2-std", "std.dbc", raw_std);
    const auto r5 = reg.register_json("CAN2", "can2-j1939", "j1939.yaml", j1939_pgn);
    CHECK(r4.ok && r5.ok);

    CHECK_EQ(reg.list_sources().size(), std::size_t{5});
    CHECK_EQ(reg.list_sources("CAN1").size(), std::size_t{3});
    CHECK_EQ(reg.list_sources("CAN2").size(), std::size_t{2});

    // Duplicate source_id rejected.
    const auto dup_id = reg.register_json("CAN3", "can2-std", "other.dbc", raw_std);
    CHECK(!dup_id.ok);
    CHECK(!dup_id.is_conflict());

    // Unregister & clear APIs.
    CHECK(reg.unregister("can2-std"));
    CHECK(!reg.unregister("can2-std"));
    CHECK_EQ(reg.list_sources("CAN2").size(), std::size_t{1});

    const auto cleared_can1 = reg.clear_network("CAN1");
    CHECK_EQ(cleared_can1.size(), std::size_t{3});
    CHECK_EQ(reg.list_sources("CAN1").size(), std::size_t{0});

    const auto cleared_all = reg.clear_all();
    CHECK_EQ(cleared_all.size(), std::size_t{1});
    CHECK_EQ(reg.list_sources().size(), std::size_t{0});
}

TEST_CASE(registry_q8_sa_and_da_overlap_rules)
{
    CodecRegistry reg;

    // Different specific SAs on same PGN coexist.
    const auto r80 = reg.register_json(
        "CAN1", "src-80", "ecu80.yaml",
        wrap_messages(R"({"name": "Eng80", "kind": "j1939", "pgn": 65296, "sa": 128, "length": 8, "signals": []})"));
    const auto r81 = reg.register_json(
        "CAN1", "src-81", "ecu81.yaml",
        wrap_messages(R"({"name": "Eng81", "kind": "j1939", "pgn": 65296, "sa": 129, "length": 8, "signals": []})"));
    CHECK(r80.ok && r81.ok);

    // Wildcard SA conflicts with BOTH existing specific SA definitions and reports BOTH filenames & names!
    const auto rwild = reg.register_json(
        "CAN1", "src-wild", "generic.yaml",
        wrap_messages(R"({"name": "EngAny", "kind": "j1939", "pgn": 65296, "length": 8, "signals": []})"));
    CHECK(!rwild.ok);
    CHECK(rwild.is_conflict());
    CHECK_EQ(rwild.conflicts.size(), std::size_t{2});
    CHECK(rwild.conflicts[0].existing_file == "ecu80.yaml");
    CHECK(rwild.conflicts[0].existing_definition == "Eng80");
    CHECK(rwild.conflicts[0].incoming_file == "generic.yaml");
    CHECK(rwild.conflicts[0].incoming_definition == "EngAny");
    CHECK(rwild.error.find("ecu80.yaml") != std::string::npos);
    CHECK(rwild.error.find("Eng80") != std::string::npos);
    CHECK(rwild.error.find("generic.yaml") != std::string::npos);
    CHECK(rwild.error.find("EngAny") != std::string::npos);

    // Verify conflicts_to_json contract.
    const auto cjson = parse_json(conflicts_to_json(rwild.conflicts));
    CHECK(cjson.ok());
    const auto* carr = cjson.value->as_object()->find("conflicts")->as_array();
    CHECK(carr != nullptr && carr->size() == 2);

    // PDU1 DA filters: da=0x10 and da=0x20 coexist; wildcard DA conflicts.
    const auto d1 = reg.register_json(
        "CAN1", "src-da10", "prop_a1.yaml",
        wrap_messages(R"({"name": "Cmd10", "kind": "j1939", "pgn": 61184, "da": 16, "length": 8, "signals": []})"));
    const auto d2 = reg.register_json(
        "CAN1", "src-da20", "prop_a2.yaml",
        wrap_messages(R"({"name": "Cmd20", "kind": "j1939", "pgn": 61184, "da": 32, "length": 8, "signals": []})"));
    CHECK(d1.ok && d2.ok);

    const auto dwild = reg.register_json(
        "CAN1", "src-dawild", "prop_any.yaml",
        wrap_messages(R"({"name": "CmdAny", "kind": "j1939", "pgn": 61184, "length": 8, "signals": []})"));
    CHECK(!dwild.ok && dwild.is_conflict());
    CHECK_EQ(dwild.conflicts.size(), std::size_t{2});
}

TEST_CASE(registry_q8_selector_bit_satisfiability_matrix)
{
    // 1. Same layout, different values -> coexist; same value -> conflict; wildcard -> conflict.
    {
        CodecRegistry reg;
        CHECK(reg.register_json("CAN1", "s1", "a.yaml", wrap_messages(
            R"({"name": "A", "kind": "j1939", "pgn": 61184, "length": 8,
                "selector": {"start_bit": 0, "length": 8, "byte_order": "little", "value": "1"}, "signals": []})")).ok);
        CHECK(reg.register_json("CAN1", "s2", "b.yaml", wrap_messages(
            R"({"name": "B", "kind": "j1939", "pgn": 61184, "length": 3,
                "selector": {"start_bit": 0, "length": 8, "byte_order": "little", "value": "2"}, "signals": []})")).ok);
        const auto same_val = reg.register_json("CAN1", "s3", "c.yaml", wrap_messages(
            R"({"name": "C", "kind": "j1939", "pgn": 61184, "length": 8,
                "selector": {"start_bit": 0, "length": 8, "byte_order": "little", "value": "1"}, "signals": []})"));
        CHECK(!same_val.ok && same_val.is_conflict());
        const auto no_sel = reg.register_json("CAN1", "s4", "d.yaml", wrap_messages(
            R"({"name": "D", "kind": "j1939", "pgn": 61184, "length": 8, "signals": []})"));
        CHECK(!no_sel.ok && no_sel.is_conflict());
    }

    // 2. Disjoint selector bit positions (byte 0 vs byte 1) -> CONFLICT (payload [1, 2, ...] matches both!).
    {
        CodecRegistry reg;
        CHECK(reg.register_json("CAN1", "s1", "a.yaml", wrap_messages(
            R"({"name": "ByByte0", "kind": "j1939", "pgn": 61184, "length": 8,
                "selector": {"start_bit": 0, "length": 8, "value": "1"}, "signals": []})")).ok);
        const auto disjoint = reg.register_json("CAN1", "s2", "b.yaml", wrap_messages(
            R"({"name": "ByByte1", "kind": "j1939", "pgn": 61184, "length": 8,
                "selector": {"start_bit": 8, "length": 8, "value": "2"}, "signals": []})"));
        CHECK(!disjoint.ok && disjoint.is_conflict());
    }

    // 3. Partially overlapping selector bit positions:
    //    A: bits 0..7 = 0x12 (bits 4..7 = 0x1)
    //    B_compat: bits 4..11 = 0x31 (bits 4..7 = 0x1 -> COMPATIBLE -> CONFLICT)
    //    B_contra: bits 4..11 = 0x32 (bits 4..7 = 0x2 -> CONTRADICTORY -> COEXIST)
    {
        CodecRegistry reg;
        CHECK(reg.register_json("CAN1", "s1", "a.yaml", wrap_messages(
            R"({"name": "A", "kind": "j1939", "pgn": 61184, "length": 8,
                "selector": {"start_bit": 0, "length": 8, "value": "0x12"}, "signals": []})")).ok);
        const auto compat = reg.register_json("CAN1", "s2", "compat.yaml", wrap_messages(
            R"({"name": "Compat", "kind": "j1939", "pgn": 61184, "length": 8,
                "selector": {"start_bit": 4, "length": 8, "value": "0x31"}, "signals": []})"));
        CHECK(!compat.ok && compat.is_conflict());

        const auto contra = reg.register_json("CAN1", "s3", "contra.yaml", wrap_messages(
            R"({"name": "Contra", "kind": "j1939", "pgn": 61184, "length": 8,
                "selector": {"start_bit": 4, "length": 8, "value": "0x32"}, "signals": []})"));
        CHECK(contra.ok);
    }

    // 4. Mixed LittleEndian vs BigEndian selector on same bytes 0..1:
    //    LE start_bit=0 len=16 val=0x0102 -> byte0=0x02, byte1=0x01.
    //    BE start_bit=7 len=16 val=0x0201 -> byte0=0x02, byte1=0x01 -> CONFLICT!
    //    BE start_bit=7 len=16 val=0x0102 -> byte0=0x01, byte1=0x02 -> COEXIST!
    {
        CodecRegistry reg;
        CHECK(reg.register_json("CAN1", "le", "le.yaml", wrap_messages(
            R"({"name": "LE", "kind": "raw", "can_id": 10, "extended": false, "length": 8,
                "selector": {"start_bit": 0, "length": 16, "byte_order": "little", "value": "0x0102"}, "signals": []})")).ok);
        const auto be_same = reg.register_json("CAN1", "be1", "be1.yaml", wrap_messages(
            R"({"name": "BE_Same", "kind": "raw", "can_id": 10, "extended": false, "length": 8,
                "selector": {"start_bit": 7, "length": 16, "byte_order": "big", "value": "0x0201"}, "signals": []})"));
        CHECK(!be_same.ok && be_same.is_conflict());

        const auto be_diff = reg.register_json("CAN1", "be2", "be2.yaml", wrap_messages(
            R"({"name": "BE_Diff", "kind": "raw", "can_id": 10, "extended": false, "length": 8,
                "selector": {"start_bit": 7, "length": 16, "byte_order": "big", "value": "0x0102"}, "signals": []})"));
        CHECK(be_diff.ok);
    }

    // 5. Differing message lengths do NOT disambiguate (longer payloads match shorter definitions).
    {
        CodecRegistry reg;
        CHECK(reg.register_json("CAN1", "s1", "short.yaml", wrap_messages(
            R"({"name": "Short8", "kind": "j1939", "pgn": 65296, "length": 8, "signals": []})")).ok);
        const auto longer = reg.register_json("CAN1", "s2", "long.yaml", wrap_messages(
            R"({"name": "Long20", "kind": "j1939", "pgn": 65296, "length": 20, "signals": []})"));
        CHECK(!longer.ok && longer.is_conflict());
    }
}

TEST_CASE(registry_transactional_rollback_and_intra_file_conflicts)
{
    CodecRegistry reg;
    CHECK(reg.register_json("CAN1", "base", "base.yaml", wrap_messages(
        R"({"name": "BaseMsg", "kind": "j1939", "pgn": 65296, "length": 8, "signals": []})")).ok);

    // Incoming file has 1 non-conflicting message (0xFF11) + 1 conflicting message (0xFF10).
    // Transactional guarantee: NEITHER is registered!
    const auto batch = reg.register_json("CAN1", "batch", "batch.yaml", wrap_messages(
        R"({"name": "GoodNew", "kind": "j1939", "pgn": 65297, "length": 8, "signals": []},
           {"name": "BadDup", "kind": "j1939", "pgn": 65296, "length": 8, "signals": []})"));
    CHECK(!batch.ok && batch.is_conflict());
    CHECK_EQ(reg.list_sources("CAN1").size(), std::size_t{1});

    // GoodNew must NOT have leaked into the registry.
    const std::array<std::uint8_t, 8> data{};
    const auto dec = reg.decode_j1939(J1939MessageInput{.network = "CAN1", .pgn = 65297, .data = data});
    CHECK(dec.status == DecodeStatus::Unmatched);

    // Intra-file conflict (two conflicting messages in the same file) is rejected atomically.
    const auto intra = reg.register_json("CAN2", "intra", "bad_self.yaml", wrap_messages(
        R"({"name": "First", "kind": "j1939", "pgn": 65300, "length": 8, "signals": []},
           {"name": "Second", "kind": "j1939", "pgn": 65300, "sa": 10, "length": 8, "signals": []})"));
    CHECK(!intra.ok && intra.is_conflict());
    CHECK(intra.conflicts[0].existing_file == "bad_self.yaml");
    CHECK(intra.conflicts[0].incoming_file == "bad_self.yaml");
    CHECK(intra.conflicts[0].existing_definition == "First");
    CHECK(intra.conflicts[0].incoming_definition == "Second");
    CHECK_EQ(reg.list_sources("CAN2").size(), std::size_t{0});
}

TEST_CASE(registry_concurrent_decode_and_mutation_tsan_safe)
{
    CodecRegistry reg;
    const std::string def_a = wrap_messages(
        R"({"name": "A", "kind": "j1939", "pgn": 65296, "length": 8,
            "signals": [{"name": "rpm", "start_bit": 0, "length": 16, "scale": 0.125}]})");
    const std::string def_b = wrap_messages(
        R"({"name": "B", "kind": "raw", "can_id": 291, "extended": false, "length": 8,
            "signals": [{"name": "v", "start_bit": 0, "length": 8, "scale": -1.0, "offset": 100.0}]})");

    CHECK(reg.register_json("CAN1", "steady", "a.yaml", def_a).ok);

    std::atomic<bool> stop{false};
    std::vector<std::thread> readers;
    for (int t = 0; t < 4; ++t)
    {
        readers.emplace_back([&]() {
            const std::array<std::uint8_t, 8> bytes{0x40, 0x1F, 0, 0, 0, 0, 0, 0};
            while (!stop.load(std::memory_order_relaxed))
            {
                const auto rj = reg.decode_j1939(J1939MessageInput{.network = "CAN1", .pgn = 65296, .data = bytes});
                CHECK(rj.status == DecodeStatus::Decoded);
                const auto rr = reg.decode_raw(RawFrameInput{.network = "CAN1", .can_id = 291, .extended = false, .data = bytes});
                CHECK(rr.status == DecodeStatus::Decoded || rr.status == DecodeStatus::Unmatched);
                const auto list = reg.list_sources("CAN1");
                CHECK(list.size() >= 1);
            }
        });
    }

    for (int i = 0; i < 40; ++i)
    {
        const auto added = reg.register_json("CAN1", "churn", "b.dbc", def_b);
        CHECK(added.ok);
        CHECK(reg.unregister("churn"));
    }

    stop.store(true, std::memory_order_relaxed);
    for (auto& th : readers)
    {
        th.join();
    }
}
