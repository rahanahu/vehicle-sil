// SPDX-License-Identifier: MIT
//
// Unit tests for canonical JSON codec definition parsing and validation (schema_version == 1).
#include "test_harness.hpp"
#include "vehicle_sil/can_codec/can_codec.hpp"

#include <cstdint>
#include <limits>
#include <string>

using namespace vehicle_sil::can_codec;

TEST_CASE(schema_parses_valid_j1939_and_raw_definitions_with_64bit_strings)
{
    const std::string json = R"json({
        "schema_version": 1,
        "source_name": "mixed.yaml",
        "messages": [
            {
                "name": "WideCounters",
                "kind": "j1939",
                "pgn": 130848,
                "sa": 128,
                "length": 16,
                "comment": "64-bit unsigned and signed signals",
                "signals": [
                    {
                        "name": "total_u64",
                        "start_bit": 0,
                        "length": 64,
                        "byte_order": "little",
                        "signed": false,
                        "kind": "numeric",
                        "scale": 1.0,
                        "offset": 0.0,
                        "raw_min": "0",
                        "raw_max": "18446744073709551614",
                        "special_values": [
                            {"name": "not_available", "first": "0xFFFFFFFFFFFFFFFF", "last": "0xFFFFFFFFFFFFFFFF"}
                        ]
                    },
                    {
                        "name": "delta_i64",
                        "start_bit": 64,
                        "length": 64,
                        "byte_order": "little",
                        "signed": true,
                        "scale": -0.5,
                        "offset": 100.0,
                        "raw_min": "-9223372036854775807",
                        "raw_max": "9223372036854775807",
                        "special_values": [
                            {"name": "error", "first": "-9223372036854775808", "last": "-9223372036854775808"}
                        ]
                    }
                ]
            },
            {
                "name": "RawStdFrame",
                "kind": "raw",
                "can_id": 291,
                "extended": false,
                "length": 8,
                "signals": [
                    {
                        "name": "mode",
                        "start_bit": 0,
                        "length": 2,
                        "kind": "enum",
                        "enumerators": [
                            {"name": "off", "value": "0"},
                            {"name": "on", "value": "1"}
                        ],
                        "special_values": [
                            {"name": "error", "first": "2", "last": "2"},
                            {"name": "not_available", "first": "3", "last": "3"}
                        ]
                    }
                ]
            }
        ]
    })json";

    const auto res = parse_definition_json(json);
    CHECK(res.ok());
    CHECK(res.document->source_name == "mixed.yaml");
    CHECK_EQ(res.document->messages.size(), std::size_t{2});

    const auto& wide = res.document->messages[0];
    CHECK(wide.kind == MatchKind::J1939);
    CHECK_EQ(wide.pgn, std::uint32_t{0x1FF20});
    CHECK(wide.sa == std::optional<std::uint8_t>(0x80));
    CHECK(!wide.da.has_value());
    CHECK_EQ(wide.signals[0].layout.raw_max, std::uint64_t{0xFFFFFFFFFFFFFFFEull});
    CHECK_EQ(wide.signals[0].special_values[0].first, std::uint64_t{0xFFFFFFFFFFFFFFFFull});
    CHECK_EQ(wide.signals[1].layout.scale, -0.5);
    CHECK_EQ(static_cast<std::int64_t>(wide.signals[1].layout.raw_min),
             (std::numeric_limits<std::int64_t>::min)() + 1);
    CHECK_EQ(static_cast<std::int64_t>(wide.signals[1].special_values[0].first),
             (std::numeric_limits<std::int64_t>::min)());

    const auto& raw = res.document->messages[1];
    CHECK(raw.kind == MatchKind::Raw);
    CHECK_EQ(raw.can_id, std::uint32_t{0x123});
    CHECK(!raw.extended);
    CHECK(raw.signals[0].kind == SignalKind::Enum);
    CHECK_EQ(raw.signals[0].layout.raw_min, std::uint64_t{0});
    CHECK_EQ(raw.signals[0].layout.raw_max, std::uint64_t{1});
}

TEST_CASE(schema_rejects_numeric_64bit_fields)
{
    // raw_min as number -> rejected
    const auto r1 = parse_definition_json(R"json({
        "schema_version": 1,
        "messages": [{
            "name": "M", "kind": "raw", "can_id": 1, "extended": false, "length": 8,
            "signals": [{"name": "s", "start_bit": 0, "length": 16, "raw_min": 0}]
        }]
    })json");
    CHECK(!r1.ok());
    CHECK(r1.error.find("string") != std::string::npos);

    // special_values.first as number -> rejected
    const auto r2 = parse_definition_json(R"json({
        "schema_version": 1,
        "messages": [{
            "name": "M", "kind": "raw", "can_id": 1, "extended": false, "length": 8,
            "signals": [{
                "name": "s", "start_bit": 0, "length": 8, "raw_max": "254",
                "special_values": [{"name": "not_available", "first": 255, "last": "255"}]
            }]
        }]
    })json");
    CHECK(!r2.ok());
    CHECK(r2.error.find("string") != std::string::npos);

    // enumerators.value as number -> rejected
    const auto r3 = parse_definition_json(R"json({
        "schema_version": 1,
        "messages": [{
            "name": "M", "kind": "raw", "can_id": 1, "extended": false, "length": 8,
            "signals": [{
                "name": "s", "start_bit": 0, "length": 2, "kind": "enum",
                "enumerators": [{"name": "a", "value": 0}]
            }]
        }]
    })json");
    CHECK(!r3.ok());
    CHECK(r3.error.find("string") != std::string::npos);

    // selector.value as number -> rejected
    const auto r4 = parse_definition_json(R"json({
        "schema_version": 1,
        "messages": [{
            "name": "M", "kind": "j1939", "pgn": 61184, "length": 8,
            "selector": {"start_bit": 0, "length": 8, "value": 1},
            "signals": []
        }]
    })json");
    CHECK(!r4.ok());
    CHECK(r4.error.find("string") != std::string::npos);
}

TEST_CASE(schema_rejects_invalid_pgn_da_can_id_scale_and_overlaps)
{
    // Wrong schema_version
    CHECK(!parse_definition_json(R"({"schema_version": 2, "messages": []})").ok());

    // Unknown top-level key
    CHECK(!parse_definition_json(R"({"schema_version": 1, "extra": 1, "messages": []})").ok());

    // PDU1 PGN with non-zero PS (0xEF12)
    const auto bad_pdu1 = parse_definition_json(R"json({
        "schema_version": 1,
        "messages": [{"name": "M", "kind": "j1939", "pgn": 61202, "length": 8, "signals": []}]
    })json");
    CHECK(!bad_pdu1.ok());
    CHECK(bad_pdu1.error.find("PDU1") != std::string::npos);

    // PDU2 PGN with non-null da
    const auto bad_pdu2_da = parse_definition_json(R"json({
        "schema_version": 1,
        "messages": [{"name": "M", "kind": "j1939", "pgn": 65280, "da": 16, "length": 8, "signals": []}]
    })json");
    CHECK(!bad_pdu2_da.ok());
    CHECK(bad_pdu2_da.error.find("PDU2") != std::string::npos);

    // Standard CAN ID > 0x7FF
    const auto bad_std_id = parse_definition_json(R"json({
        "schema_version": 1,
        "messages": [{"name": "M", "kind": "raw", "can_id": 2048, "extended": false, "length": 8, "signals": []}]
    })json");
    CHECK(!bad_std_id.ok());

    // Scale == 0 rejected
    const auto bad_scale = parse_definition_json(R"json({
        "schema_version": 1,
        "messages": [{
            "name": "M", "kind": "raw", "can_id": 1, "extended": false, "length": 8,
            "signals": [{"name": "s", "start_bit": 0, "length": 8, "scale": 0}]
        }]
    })json");
    CHECK(!bad_scale.ok());
    CHECK(bad_scale.error.find("scale") != std::string::npos);

    // Signal exceeds message length
    const auto oob = parse_definition_json(R"json({
        "schema_version": 1,
        "messages": [{
            "name": "M", "kind": "raw", "can_id": 1, "extended": false, "length": 2,
            "signals": [{"name": "s", "start_bit": 12, "length": 8}]
        }]
    })json");
    CHECK(!oob.ok());

    // Overlapping signals within same message (Motorola big endian)
    const auto overlap = parse_definition_json(R"json({
        "schema_version": 1,
        "messages": [{
            "name": "M", "kind": "raw", "can_id": 1, "extended": false, "length": 8,
            "signals": [
                {"name": "a", "start_bit": 14, "length": 1},
                {"name": "b", "start_bit": 7, "length": 10, "byte_order": "big"}
            ]
        }]
    })json");
    CHECK(!overlap.ok());
    CHECK(overlap.error.find("overlaps") != std::string::npos);

    // Special value overlapping valid range [raw_min, raw_max]
    const auto sv_overlap = parse_definition_json(R"json({
        "schema_version": 1,
        "messages": [{
            "name": "M", "kind": "raw", "can_id": 1, "extended": false, "length": 8,
            "signals": [{
                "name": "s", "start_bit": 0, "length": 8, "raw_min": "0", "raw_max": "255",
                "special_values": [{"name": "not_available", "first": "255", "last": "255"}]
            }]
        }]
    })json");
    CHECK(!sv_overlap.ok());
    CHECK(sv_overlap.error.find("overlaps valid range") != std::string::npos);
}

TEST_CASE(schema_64bit_hex_bounds_overflows_and_motorola_bit0_wrap)
{
    // Exact 64-bit hex boundaries: -0x8000000000000000 (INT64_MIN) and 0xFFFFFFFFFFFFFFFF (UINT64_MAX).
    const auto hex_ok = parse_definition_json(R"json({
        "schema_version": 1,
        "messages": [{
            "name": "HexBounds", "kind": "raw", "can_id": 1, "extended": false, "length": 16,
            "signals": [
                {"name": "s64", "start_bit": 0, "length": 64, "signed": true,
                 "raw_min": "-0x8000000000000000", "raw_max": "0x7FFFFFFFFFFFFFFF"},
                {"name": "u64", "start_bit": 64, "length": 64, "signed": false,
                 "raw_min": "0x0", "raw_max": "0xFFFFFFFFFFFFFFFF"}
            ]
        }]
    })json");
    CHECK(hex_ok.ok());
    CHECK_EQ(static_cast<std::int64_t>(hex_ok.document->messages[0].signals[0].layout.raw_min),
             (std::numeric_limits<std::int64_t>::min)());
    CHECK_EQ(hex_ok.document->messages[0].signals[1].layout.raw_max,
             (std::numeric_limits<std::uint64_t>::max)());

    // Overflow and negative-zero-on-unsigned rejections.
    CHECK(!parse_definition_json(R"json({
        "schema_version": 1,
        "messages": [{"name": "M", "kind": "raw", "can_id": 1, "extended": false, "length": 8,
            "signals": [{"name": "s", "start_bit": 0, "length": 64, "signed": true,
                         "raw_min": "-9223372036854775809"}]}]
    })json").ok());
    CHECK(!parse_definition_json(R"json({
        "schema_version": 1,
        "messages": [{"name": "M", "kind": "raw", "can_id": 1, "extended": false, "length": 8,
            "signals": [{"name": "u", "start_bit": 0, "length": 64, "signed": false,
                         "raw_max": "18446744073709551616"}]}]
    })json").ok());
    CHECK(!parse_definition_json(R"json({
        "schema_version": 1,
        "messages": [{"name": "M", "kind": "raw", "can_id": 1, "extended": false, "length": 8,
            "signals": [{"name": "u", "start_bit": 0, "length": 8, "signed": false,
                         "raw_min": "-0"}]}]
    })json").ok());

    // Motorola bit-0 wrapping (start_bit=0, length=2 occupies bit 0 then bit 15 in byte 1):
    // 1) Out of bounds on a 1-byte message.
    CHECK(!parse_definition_json(R"json({
        "schema_version": 1,
        "messages": [{"name": "M", "kind": "raw", "can_id": 1, "extended": false, "length": 1,
            "signals": [{"name": "be", "start_bit": 0, "length": 2, "byte_order": "big"}]}]
    })json").ok());

    // 2) Overlaps an Intel signal at bit 15 on a 2-byte message.
    const auto wrap_overlap = parse_definition_json(R"json({
        "schema_version": 1,
        "messages": [{"name": "M", "kind": "raw", "can_id": 1, "extended": false, "length": 2,
            "signals": [
                {"name": "be", "start_bit": 0, "length": 2, "byte_order": "big"},
                {"name": "le", "start_bit": 15, "length": 1, "byte_order": "little"}
            ]}]
    })json");
    CHECK(!wrap_overlap.ok());
    CHECK(wrap_overlap.error.find("bit 15") != std::string::npos);
}
