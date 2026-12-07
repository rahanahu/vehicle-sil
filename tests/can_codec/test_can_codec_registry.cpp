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

TEST_CASE(registry_auto_source_id_does_not_skip_on_failed_registrations)
{
    CodecRegistry reg;
    const std::string msg1 = wrap_messages(
        R"({"name": "M1", "kind": "raw", "can_id": 256, "extended": false, "length": 8, "signals": []})");
    const std::string msg2 = wrap_messages(
        R"({"name": "M2", "kind": "raw", "can_id": 257, "extended": false, "length": 8, "signals": []})");
    const std::string intra_conflict = wrap_messages(
        R"({"name": "A", "kind": "raw", "can_id": 300, "extended": false, "length": 8, "signals": []},
           {"name": "B", "kind": "raw", "can_id": 300, "extended": false, "length": 8, "signals": []})");

    const auto r1 = reg.register_json("CAN1", "", "m1.yaml", msg1);
    CHECK(r1.ok);
    CHECK(r1.source->id == "src-1");

    // Cross-file Q8 conflict with auto-allocated source_id must not advance next_auto_id.
    const auto r_cross = reg.register_json("CAN1", "", "dup.yaml", msg1);
    CHECK(!r_cross.ok && r_cross.is_conflict());

    // Intra-file Q8 conflict with auto-allocated source_id must not advance next_auto_id.
    const auto r_intra = reg.register_json("CAN1", "", "intra.yaml", intra_conflict);
    CHECK(!r_intra.ok && r_intra.is_conflict());

    // Invalid document with auto-allocated source_id must not advance next_auto_id.
    DefinitionDocument bad_doc{};
    bad_doc.source_name = "bad.yaml";
    bad_doc.messages.push_back(MessageDef{
        .name = "Bad",
        .kind = MatchKind::Raw,
        .can_id = 0x900u, // Invalid standard ID (> 0x7FF)
        .extended = false,
        .length = 8,
    });
    const auto r_bad = reg.register_document("CAN1", "", "bad.yaml", std::move(bad_doc));
    CHECK(!r_bad.ok);

    // Next successful auto-allocated registration must receive "src-2" with no gap.
    const auto r2 = reg.register_json("CAN1", "", "m2.yaml", msg2);
    CHECK(r2.ok);
    CHECK(r2.source->id == "src-2");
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
                const auto msgs = reg.list_messages("CAN1");
                CHECK(msgs.size() >= 1);
                const auto by_name = reg.find_messages_by_name("CAN1", "A");
                CHECK_EQ(by_name.size(), std::size_t{1});
            }
        });
    }

    const auto parsed_b = parse_definition_json(def_b, "b.dbc");
    CHECK(parsed_b.ok());
    for (int i = 0; i < 40; ++i)
    {
        const auto added = (i % 2 == 0) ? reg.register_json("CAN1", "churn", "b.dbc", def_b)
                                        : reg.register_document("CAN1", "churn", "b.dbc", *parsed_b.document);
        CHECK(added.ok);
        CHECK(reg.unregister("churn"));
    }

    stop.store(true, std::memory_order_relaxed);
    for (auto& th : readers)
    {
        th.join();
    }
}

TEST_CASE(registry_register_document_validation_and_conflicts)
{
    // 1. Valid in-memory DefinitionDocument registers and decodes cleanly.
    DefinitionDocument doc{};
    doc.source_name = "in_memory.dbc";
    {
        MessageDef m{};
        m.name = "EngineSpeed";
        m.kind = MatchKind::J1939;
        m.pgn = 0xF004u;
        m.sa = std::uint8_t{0x00};
        m.length = 8;
        SignalDef s{};
        s.name = "rpm";
        s.kind = SignalKind::Numeric;
        s.unit = "rpm";
        s.spn = 190u;
        s.layout = vehicle_sil::j1939::codec::SignalLayout{
            .start_bit = 24,
            .length = 16,
            .byte_order = vehicle_sil::j1939::codec::ByteOrder::LittleEndian,
            .is_signed = false,
            .scale = 0.125,
            .offset = 0.0,
            .raw_min = 0,
            .raw_max = 64255,
        };
        s.special_values.push_back(SpecialValueDef{.name = "not_available", .first = 0xFF00, .last = 0xFFFF, .send = 0xFFFF});
        m.signals.push_back(std::move(s));
        doc.messages.push_back(std::move(m));
    }

    CodecRegistry reg;
    // Empty filename falls back to doc.source_name.
    const auto r_ok = reg.register_document("CAN1", "doc-1", "", doc);
    CHECK(r_ok.ok);
    CHECK(r_ok.source.has_value());
    CHECK(r_ok.source->filename == "in_memory.dbc");
    CHECK_EQ(r_ok.source->j1939_count, std::size_t{1});

    const std::array<std::uint8_t, 8> payload{0, 0, 0, 0x40, 0x1F, 0, 0, 0};
    const auto dec = reg.decode_j1939(J1939MessageInput{.network = "CAN1", .pgn = 0xF004u, .sa = 0x00, .data = payload});
    CHECK(dec.status == DecodeStatus::Decoded);
    CHECK_EQ(dec.signals.size(), std::size_t{1});
    CHECK(dec.signals[0].physical.has_value());
    CHECK_EQ(*dec.signals[0].physical, 1000.0);

    // 2. Q8 conflict between register_json and register_document is detected transactionally.
    const auto r_conflict = reg.register_json(
        "CAN1", "json-dup", "dup.yaml",
        wrap_messages(R"({"name": "EecAny", "kind": "j1939", "pgn": 61444, "length": 8, "signals": []})"));
    CHECK(!r_conflict.ok && r_conflict.is_conflict());
    CHECK_EQ(r_conflict.conflicts.size(), std::size_t{1});
    CHECK(r_conflict.conflicts[0].existing_file == "in_memory.dbc");
    CHECK(r_conflict.conflicts[0].incoming_file == "dup.yaml");

    // 3. Invalid DefinitionDocument rejected before touching registry.
    DefinitionDocument bad_doc{};
    bad_doc.source_name = "bad.dbc";
    {
        MessageDef bad_msg{};
        bad_msg.name = "BadPdu2Da";
        bad_msg.kind = MatchKind::J1939;
        bad_msg.pgn = 0xF004u;
        bad_msg.da = std::uint8_t{0x10}; // Invalid: PDU2 cannot have DA.
        bad_msg.length = 8;
        bad_doc.messages.push_back(std::move(bad_msg));
    }
    std::string val_err;
    CHECK(!validate_document(bad_doc, val_err));
    CHECK(val_err.find("PDU2") != std::string::npos);

    const auto r_bad = reg.register_document("CAN1", "bad-1", "bad.dbc", bad_doc);
    CHECK(!r_bad.ok);
    CHECK(!r_bad.is_conflict());
    CHECK(r_bad.error.find("PDU2") != std::string::npos);
    CHECK_EQ(reg.list_sources("CAN1").size(), std::size_t{1});

    // Empty network or empty filename + empty source_name rejected.
    DefinitionDocument empty_name_doc{};
    CHECK(!reg.register_document("", "x", "f.dbc", empty_name_doc).ok);
    CHECK(!reg.register_document("CAN1", "x", "", empty_name_doc).ok);
}

TEST_CASE(validate_document_enforces_schema_invariants)
{
    auto make_base_raw = []() {
        DefinitionDocument doc{};
        MessageDef m{};
        m.name = "M";
        m.kind = MatchKind::Raw;
        m.can_id = 0x100u;
        m.extended = false;
        m.length = 8;
        doc.messages.push_back(std::move(m));
        return doc;
    };

    std::string err;
    CHECK(validate_document(make_base_raw(), err));

    // Duplicate message names rejected.
    {
        auto doc = make_base_raw();
        doc.messages.push_back(doc.messages[0]);
        doc.messages[1].can_id = 0x101u;
        CHECK(!validate_document(doc, err));
        CHECK(err.find("duplicate message name") != std::string::npos);
    }

    // Standard CAN ID > 0x7FF rejected.
    {
        auto doc = make_base_raw();
        doc.messages[0].can_id = 0x800u;
        CHECK(!validate_document(doc, err));
    }

    // Raw message with J1939 fields rejected.
    {
        auto doc = make_base_raw();
        doc.messages[0].sa = std::uint8_t{1};
        CHECK(!validate_document(doc, err));
    }

    // PDU1 PGN with non-zero PS rejected.
    {
        DefinitionDocument doc{};
        MessageDef m{};
        m.name = "BadPdu1";
        m.kind = MatchKind::J1939;
        m.pgn = 0xEF21u;
        m.length = 8;
        doc.messages.push_back(std::move(m));
        CHECK(!validate_document(doc, err));
        CHECK(err.find("PDU1") != std::string::npos);
    }

    // Overlapping signals rejected.
    {
        auto doc = make_base_raw();
        SignalDef a{};
        a.name = "a";
        a.layout = vehicle_sil::j1939::codec::SignalLayout{.start_bit = 0, .length = 8, .raw_min = 0, .raw_max = 255};
        SignalDef b{};
        b.name = "b";
        b.layout = vehicle_sil::j1939::codec::SignalLayout{.start_bit = 4, .length = 8, .raw_min = 0, .raw_max = 255};
        doc.messages[0].signals = {a, b};
        CHECK(!validate_document(doc, err));
        CHECK(err.find("overlaps") != std::string::npos);
    }

    // Special value overlapping valid range on numeric signal rejected.
    {
        auto doc = make_base_raw();
        SignalDef s{};
        s.name = "s";
        s.layout = vehicle_sil::j1939::codec::SignalLayout{.start_bit = 0, .length = 8, .raw_min = 0, .raw_max = 255};
        s.special_values.push_back(SpecialValueDef{.name = "not_available", .first = 255, .last = 255, .send = 255});
        doc.messages[0].signals.push_back(std::move(s));
        CHECK(!validate_document(doc, err));
        CHECK(err.find("overlaps valid range") != std::string::npos);
    }

    // Enum signal with scale != 1 or empty enumerators rejected.
    {
        auto doc = make_base_raw();
        SignalDef s{};
        s.name = "e";
        s.kind = SignalKind::Enum;
        s.layout = vehicle_sil::j1939::codec::SignalLayout{.start_bit = 0, .length = 2, .scale = 2.0, .raw_min = 0, .raw_max = 1};
        s.enumerators.push_back(EnumeratorDef{.name = "a", .value = 0});
        doc.messages[0].signals.push_back(std::move(s));
        CHECK(!validate_document(doc, err));
    }
    {
        auto doc = make_base_raw();
        SignalDef s{};
        s.name = "e";
        s.kind = SignalKind::Enum;
        s.layout = vehicle_sil::j1939::codec::SignalLayout{.start_bit = 0, .length = 2, .raw_min = 0, .raw_max = 1};
        doc.messages[0].signals.push_back(std::move(s));
        CHECK(!validate_document(doc, err));
    }
}

TEST_CASE(registry_schema_introspection_and_name_ambiguity)
{
    CodecRegistry reg;

    // Two sources on CAN1 define the SAME message name "EEC1" with disjoint SAs (Q8 allows both!).
    const std::string eec1_sa0 = wrap_messages(R"json({
        "name": "EEC1",
        "kind": "j1939",
        "pgn": 61444,
        "sa": 0,
        "length": 8,
        "signals": [
            {
                "name": "EngineSpeed",
                "start_bit": 24,
                "length": 16,
                "scale": 0.125,
                "offset": 0.0,
                "raw_min": "0",
                "raw_max": "64255",
                "unit": "rpm",
                "special_values": [
                    {"name": "not_available", "first": "0xFF00", "last": "0xFFFF"}
                ]
            }
        ]
    })json");
    const std::string eec1_sa1 = wrap_messages(R"json({
        "name": "EEC1",
        "kind": "j1939",
        "pgn": 61444,
        "sa": 1,
        "length": 8,
        "signals": [
            {
                "name": "Mode",
                "start_bit": 0,
                "length": 2,
                "kind": "enum",
                "enumerators": [
                    {"name": "off", "value": "0"},
                    {"name": "on", "value": "1"}
                ]
            }
        ]
    })json");
    const std::string raw_can2 = wrap_messages(R"json({
        "name": "BrakeCmd",
        "kind": "raw",
        "can_id": 512,
        "extended": false,
        "length": 8,
        "selector": {"start_bit": 0, "length": 8, "value": "0x01"},
        "signals": [
            {"name": "pressure", "start_bit": 8, "length": 16, "scale": 0.1, "offset": 0.0, "unit": "bar"}
        ]
    })json");

    CHECK(reg.register_json("CAN1", "src-ecu0", "ecu0.yaml", eec1_sa0).ok);
    CHECK(reg.register_json("CAN1", "src-ecu1", "ecu1.yaml", eec1_sa1).ok);
    CHECK(reg.register_json("CAN2", "src-brake", "brake.dbc", raw_can2).ok);

    // list_messages across all networks preserves registration order.
    const auto all_msgs = reg.list_messages();
    CHECK_EQ(all_msgs.size(), std::size_t{3});
    CHECK(all_msgs[0].source_id == "src-ecu0");
    CHECK(all_msgs[0].network == "CAN1");
    CHECK(all_msgs[0].filename == "ecu0.yaml");
    CHECK(all_msgs[0].definition.name == "EEC1");
    CHECK(all_msgs[0].definition.kind == MatchKind::J1939);
    CHECK_EQ(all_msgs[0].definition.pgn, std::uint32_t{61444});
    CHECK(all_msgs[0].definition.sa == std::optional<std::uint8_t>{0});
    CHECK_EQ(all_msgs[0].definition.signals.size(), std::size_t{1});
    CHECK(all_msgs[0].definition.signals[0].name == "EngineSpeed");
    CHECK(all_msgs[0].definition.signals[0].kind == SignalKind::Numeric);
    CHECK(all_msgs[0].definition.signals[0].unit == "rpm");
    CHECK_EQ(all_msgs[0].definition.signals[0].layout.scale, 0.125);
    CHECK_EQ(all_msgs[0].definition.signals[0].layout.raw_max, std::uint64_t{64255});
    CHECK_EQ(all_msgs[0].definition.signals[0].special_values.size(), std::size_t{1});

    CHECK(all_msgs[1].source_id == "src-ecu1");
    CHECK(all_msgs[1].filename == "ecu1.yaml");
    CHECK_EQ(all_msgs[1].definition.signals[0].enumerators.size(), std::size_t{2});

    CHECK(all_msgs[2].source_id == "src-brake");
    CHECK(all_msgs[2].network == "CAN2");
    CHECK(all_msgs[2].definition.kind == MatchKind::Raw);
    CHECK_EQ(all_msgs[2].definition.can_id, std::uint32_t{512});
    CHECK(!all_msgs[2].definition.extended);
    CHECK(all_msgs[2].definition.selector.has_value());
    CHECK_EQ(all_msgs[2].definition.selector->value, std::uint64_t{1});

    // Network-scoped list_messages.
    CHECK_EQ(reg.list_messages("CAN1").size(), std::size_t{2});
    CHECK_EQ(reg.list_messages("CAN2").size(), std::size_t{1});
    CHECK_EQ(reg.list_messages("CAN3").size(), std::size_t{0});

    // find_messages_by_name returns BOTH matching definitions on CAN1 (for ambiguity diagnostics).
    const auto matches = reg.find_messages_by_name("CAN1", "EEC1");
    CHECK_EQ(matches.size(), std::size_t{2});
    CHECK(matches[0].source_id == "src-ecu0");
    CHECK(matches[0].filename == "ecu0.yaml");
    CHECK(matches[0].definition.sa == std::optional<std::uint8_t>{0});
    CHECK(matches[1].source_id == "src-ecu1");
    CHECK(matches[1].filename == "ecu1.yaml");
    CHECK(matches[1].definition.sa == std::optional<std::uint8_t>{1});

    // Unknown name or wrong network returns empty.
    CHECK(reg.find_messages_by_name("CAN1", "BrakeCmd").empty());
    CHECK(reg.find_messages_by_name("CAN2", "EEC1").empty());
    CHECK_EQ(reg.find_messages_by_name("CAN2", "BrakeCmd").size(), std::size_t{1});

    // Unregistering one source removes only its entry from introspection views.
    CHECK(reg.unregister("src-ecu0"));
    const auto after_unreg = reg.find_messages_by_name("CAN1", "EEC1");
    CHECK_EQ(after_unreg.size(), std::size_t{1});
    CHECK(after_unreg[0].filename == "ecu1.yaml");
    CHECK_EQ(reg.list_messages("CAN1").size(), std::size_t{1});
    CHECK_EQ(reg.list_messages().size(), std::size_t{2});

    // clear_network and clear_all prune introspection state completely.
    (void)reg.clear_network("CAN1");
    CHECK(reg.list_messages("CAN1").empty());
    CHECK(reg.find_messages_by_name("CAN1", "EEC1").empty());
    CHECK_EQ(reg.list_messages().size(), std::size_t{1});

    (void)reg.clear_all();
    CHECK(reg.list_messages().empty());
    CHECK(reg.find_messages_by_name("CAN2", "BrakeCmd").empty());
}
