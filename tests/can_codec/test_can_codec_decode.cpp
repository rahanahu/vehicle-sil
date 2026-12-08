// SPDX-License-Identifier: MIT
//
// Unit tests for runtime CAN & J1939 decoding: raw 11/29/FD/RTR, J1939 single & TP (9..1785 B),
// Q3 non-complete transfer state behavior, negative scale, 64-bit string fidelity, special values,
// enums, DBC VAL_ on numeric signals, and exact JSON output contract.
#include "test_harness.hpp"
#include "vehicle_sil/can_codec/can_codec.hpp"
#include "vehicle_sil/json/json_reader.hpp"

#include <array>
#include <cstdint>
#include <limits>
#include <string>
#include <vector>

using namespace vehicle_sil::can_codec;
using vehicle_sil::j1939::codec::ByteOrder;
using vehicle_sil::j1939::codec::SignalState;
using vehicle_sil::json::parse_json;

TEST_CASE(decode_j1939_single_frame_signals_states_and_json_contract)
{
    CodecRegistry reg;
    const std::string def = R"json({
        "schema_version": 1,
        "messages": [
            {
                "name": "EngineStatus",
                "kind": "j1939",
                "pgn": 61444,
                "sa": 0,
                "length": 8,
                "comment": "EEC1 subset",
                "signals": [
                    {
                        "name": "speed",
                        "start_bit": 24,
                        "length": 16,
                        "byte_order": "little",
                        "signed": false,
                        "scale": 0.125,
                        "offset": 0.0,
                        "raw_min": "0",
                        "raw_max": "64255",
                        "unit": "rpm",
                        "spn": 190,
                        "special_values": [
                            {"name": "parameter_specific", "first": "0xFB00", "last": "0xFBFF"},
                            {"name": "error", "first": "0xFE00", "last": "0xFEFF"},
                            {"name": "not_available", "first": "0xFF00", "last": "0xFFFF", "send": "0xFFFF"}
                        ]
                    },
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
                    },
                    {
                        "name": "inverted_pressure",
                        "start_bit": 8,
                        "length": 8,
                        "signed": false,
                        "scale": -0.5,
                        "offset": 100.0,
                        "raw_min": "20",
                        "raw_max": "180",
                        "unit": "kPa",
                        "enumerators": [
                            {"name": "nominal", "value": "100"}
                        ]
                    },
                    {
                        "name": "big_signed",
                        "start_bit": 47,
                        "length": 12,
                        "byte_order": "big",
                        "signed": true,
                        "scale": -0.25,
                        "offset": 0.0
                    }
                ]
            }
        ]
    })json";
    CHECK(reg.register_json("CAN1", "eng-1", "engine.yaml", def).ok);

    // mode = 1 (on), inverted_pressure = 100 (phys = 100*-0.5 + 100 = 50.0, enum_name="nominal"),
    // speed = 8000 = 0x1F40 (1000.0 rpm) at bytes 3..4,
    // big_signed at byte 5 bit 7 (bit 47) len 12 = -4 (0xFFC -> byte 5 = 0xFF, byte 6 high nibble = 0xC).
    const std::array<std::uint8_t, 8> payload{0x01, 100, 0x00, 0x40, 0x1F, 0xFF, 0xC0, 0x00};
    const auto res = reg.decode_j1939(J1939MessageInput{
        .network = "CAN1",
        .pgn = 0x0F004,
        .sa = 0,
        .transfer_status = TransferStatus::Complete,
        .data = payload,
    });
    CHECK(res.matched);
    CHECK(res.status == DecodeStatus::Decoded);
    CHECK_EQ(res.signals.size(), std::size_t{4});

    CHECK(res.signals[0].state == SignalState::Valid);
    CHECK_EQ(res.signals[0].raw_unsigned, std::uint64_t{8000});
    CHECK(res.signals[0].physical == std::optional<double>(1000.0));

    CHECK(res.signals[1].state == SignalState::Valid);
    CHECK(res.signals[1].enum_name == std::optional<std::string>("on"));
    CHECK(!res.signals[1].physical.has_value());

    CHECK(res.signals[2].state == SignalState::Valid);
    CHECK(res.signals[2].physical == std::optional<double>(50.0));
    CHECK(res.signals[2].enum_name == std::optional<std::string>("nominal"));

    CHECK(res.signals[3].state == SignalState::Valid);
    CHECK_EQ(res.signals[3].raw_signed, std::int64_t{-4});
    CHECK(res.signals[3].physical == std::optional<double>(1.0));

    // Verify exact JSON output schema (PR 2 REST CanCodecDecodeResponse parity).
    const std::string json_str = to_json(res);
    const auto parsed = parse_json(json_str);
    CHECK(parsed.ok());
    const auto* root = parsed.value->as_object();
    CHECK(*root->find("kind")->as_string() == "j1939");
    CHECK(*root->find("network")->as_string() == "CAN1");
    CHECK(*root->find("matched")->as_bool() == true);
    CHECK(*root->find("status")->as_string() == "decoded");
    CHECK(*root->find("transfer_status")->as_string() == "complete");
    CHECK(*root->find("source_id")->as_string() == "eng-1");
    CHECK(*root->find("filename")->as_string() == "engine.yaml");
    CHECK_EQ(*root->find("payload_length")->as_uint64(), std::uint64_t{8});
    CHECK_EQ(*root->find("expected_length")->as_uint64(), std::uint64_t{8});
    CHECK(root->find("reason")->is_null());

    const auto* def_obj = root->find("definition")->as_object();
    CHECK(*def_obj->find("name")->as_string() == "EngineStatus");
    CHECK(*def_obj->find("match_kind")->as_string() == "j1939");
    CHECK_EQ(*def_obj->find("pgn")->as_uint64(), std::uint64_t{61444});
    CHECK(*def_obj->find("pgn_hex")->as_string() == "0xF004");
    CHECK(def_obj->find("can_id")->is_null());
    CHECK(def_obj->find("can_id_hex")->is_null());
    CHECK(def_obj->find("extended")->is_null());
    CHECK_EQ(*def_obj->find("sa")->as_uint64(), std::uint64_t{0});
    CHECK(def_obj->find("da")->is_null());

    const auto* sigs = root->find("signals")->as_array();
    CHECK(sigs != nullptr && sigs->size() == 4);
    const auto* s0 = (*sigs)[0].as_object();
    CHECK(*s0->find("raw")->as_string() == "8000");
    CHECK(*s0->find("raw_hex")->as_string() == "0x1F40");
    CHECK(*s0->find("raw_min")->as_string() == "0");
    CHECK(*s0->find("raw_max")->as_string() == "64255");
    CHECK_EQ(*s0->find("physical")->as_double(), 1000.0);
    CHECK_EQ(*s0->find("spn")->as_uint64(), std::uint64_t{190});

    // Special / OutOfRange / Error / NotAvailable states emit physical = null.
    const std::array<std::uint8_t, 8> special_payload{0x02, 5, 0x00, 0x42, 0xFB, 0x00, 0x00, 0x00};
    const auto sres = reg.decode_j1939(J1939MessageInput{.network = "CAN1", .pgn = 0x0F004, .sa = 0, .data = special_payload});
    CHECK(sres.signals[0].state == SignalState::Special);
    CHECK(sres.signals[0].special_name == std::optional<std::string>("parameter_specific"));
    CHECK(!sres.signals[0].physical.has_value());
    CHECK(sres.signals[1].state == SignalState::Error);
    CHECK(sres.signals[2].state == SignalState::OutOfRange);
    CHECK(!sres.signals[2].physical.has_value());

    // Wrong SA -> Unmatched.
    const auto wrong_sa = reg.decode_j1939(J1939MessageInput{.network = "CAN1", .pgn = 0x0F004, .sa = 1, .data = payload});
    CHECK(!wrong_sa.matched && wrong_sa.status == DecodeStatus::Unmatched);
}

TEST_CASE(decode_j1939_tp_complete_and_q3_non_complete_transfers)
{
    CodecRegistry reg;
    // 1785-byte max J1939 TP message with a signal at the very end (bytes 1783..1784).
    const std::string def = R"json({
        "schema_version": 1,
        "messages": [
            {
                "name": "MaxTpPayload",
                "kind": "j1939",
                "pgn": 65226,
                "length": 1785,
                "signals": [
                    {"name": "head_u8", "start_bit": 0, "length": 8},
                    {"name": "mid_u16", "start_bit": 72, "length": 16, "scale": 0.5, "unit": "kPa"},
                    {"name": "tail_u16", "start_bit": 14264, "length": 16, "scale": 0.01, "unit": "V"}
                ]
            }
        ]
    })json";
    CHECK(reg.register_json("CAN1", "tp-1", "tp.yaml", def).ok);

    std::vector<std::uint8_t> tp_bytes(1785, 0x00);
    tp_bytes[0] = 0xAA;
    tp_bytes[9] = 0x20;
    tp_bytes[10] = 0x01; // 0x0120 = 288 -> 144.0 kPa (beyond byte 8!)
    tp_bytes[1783] = 0xB8;
    tp_bytes[1784] = 0x0B; // 0x0BB8 = 3000 -> 30.0 V (at bytes 1783..1784!)

    const auto ok_res = reg.decode_j1939(J1939MessageInput{
        .network = "CAN1",
        .pgn = 65226,
        .sa = 0x00,
        .transfer_status = TransferStatus::Complete,
        .expected_length = 1785,
        .data = tp_bytes,
    });
    CHECK(ok_res.matched && ok_res.status == DecodeStatus::Decoded);
    CHECK_EQ(ok_res.signals.size(), std::size_t{3});
    CHECK_EQ(ok_res.signals[0].raw_unsigned, std::uint64_t{0xAA});
    CHECK(ok_res.signals[1].physical == std::optional<double>(144.0));
    CHECK(ok_res.signals[2].physical == std::optional<double>(30.0));

    // Q3: ALL non-Complete transfer statuses MUST return TransferIncomplete and ZERO physical values!
    const std::array<TransferStatus, 10> non_complete{
        TransferStatus::InProgress,      TransferStatus::Incomplete,       TransferStatus::AbortedBySender,
        TransferStatus::AbortedByReceiver, TransferStatus::TimedOut,       TransferStatus::Replaced,
        TransferStatus::Lost,            TransferStatus::Refused,          TransferStatus::Evicted,
        TransferStatus::Orphan,
    };
    for (const TransferStatus st : non_complete)
    {
        const auto inc = reg.decode_j1939(J1939MessageInput{
            .network = "CAN1",
            .pgn = 65226,
            .sa = 0x00,
            .transfer_status = st,
            .expected_length = 1785,
            .data = tp_bytes, // Even if caller passed non-empty bytes, MUST NOT decode!
        });
        CHECK(inc.status == DecodeStatus::TransferIncomplete);
        CHECK(inc.transfer_status == std::optional<TransferStatus>(st));
        CHECK(inc.signals.empty());
        // Selector-less unique match exposes definition metadata only.
        CHECK(inc.matched);
        CHECK(inc.definition.has_value() && inc.definition->name == "MaxTpPayload");
    }

    // Orphan with has_pgn == false -> TransferIncomplete, unmatched, empty signals.
    const auto orphan = reg.decode_j1939(J1939MessageInput{
        .network = "CAN1",
        .pgn = 0,
        .has_pgn = false,
        .transfer_status = TransferStatus::Orphan,
    });
    CHECK(!orphan.matched && orphan.status == DecodeStatus::TransferIncomplete && orphan.signals.empty());
}

TEST_CASE(decode_raw_can_rtr_fd_selector_short_and_64bit_precision)
{
    CodecRegistry reg;
    const std::string def = R"json({
        "schema_version": 1,
        "messages": [
            {
                "name": "Wide64",
                "kind": "raw",
                "can_id": 291,
                "extended": false,
                "length": 16,
                "signals": [
                    {"name": "u64_exact", "start_bit": 0, "length": 64, "signed": false},
                    {"name": "i64_exact", "start_bit": 64, "length": 64, "signed": true}
                ]
            },
            {
                "name": "ExtSel1",
                "kind": "raw",
                "can_id": 291,
                "extended": true,
                "length": 4,
                "selector": {"start_bit": 0, "length": 8, "value": "1"},
                "signals": [{"name": "v", "start_bit": 8, "length": 8}]
            }
        ]
    })json";
    CHECK(reg.register_json("CAN1", "raw-1", "bus.dbc", def).ok);

    // 16-byte CAN FD frame with >53-bit exact 64-bit unsigned & signed values.
    std::array<std::uint8_t, 20> fd_buf{};
    // u64 = 0x123456789ABCDEF0 (1311768467463790320) little-endian
    const std::uint64_t u_val = 0x123456789ABCDEF0ull;
    // i64 = -9223372036854775807 (INT64_MIN + 1 = 0x8000000000000001) little-endian
    const std::uint64_t i_bits = 0x8000000000000001ull;
    for (int i = 0; i < 8; ++i)
    {
        fd_buf[static_cast<std::size_t>(i)] = static_cast<std::uint8_t>((u_val >> (i * 8)) & 0xFFu);
        fd_buf[static_cast<std::size_t>(8 + i)] = static_cast<std::uint8_t>((i_bits >> (i * 8)) & 0xFFu);
    }

    // Trailing 4 extra bytes beyond length=16 are ignored cleanly.
    const auto res = reg.decode_raw(RawFrameInput{
        .network = "CAN1", .can_id = 0x123, .extended = false, .rtr = false, .data = fd_buf});
    CHECK(res.matched && res.status == DecodeStatus::Decoded);
    CHECK_EQ(res.signals[0].raw_unsigned, u_val);
    CHECK_EQ(res.signals[1].raw_signed, (std::numeric_limits<std::int64_t>::min)() + 1);

    const auto parsed = parse_json(to_json(res));
    CHECK(parsed.ok());
    const auto* def_obj = parsed.value->as_object()->find("definition")->as_object();
    CHECK(*def_obj->find("can_id_hex")->as_string() == "0x123");
    CHECK(*def_obj->find("extended")->as_bool() == false);
    const auto* sigs = parsed.value->as_object()->find("signals")->as_array();
    CHECK(*(*sigs)[0].as_object()->find("raw")->as_string() == "1311768467463790320");
    CHECK(*(*sigs)[0].as_object()->find("raw_hex")->as_string() == "0x123456789ABCDEF0");
    CHECK(*(*sigs)[1].as_object()->find("raw")->as_string() == "-9223372036854775807");
    CHECK(*(*sigs)[1].as_object()->find("raw_hex")->as_string() == "0x8000000000000001");

    // RTR frame on standard 0x123 -> RtrFrame, matched metadata, empty signals.
    const auto rtr_res = reg.decode_raw(RawFrameInput{
        .network = "CAN1", .can_id = 0x123, .extended = false, .rtr = true, .data = {}});
    CHECK(rtr_res.status == DecodeStatus::RtrFrame);
    CHECK(rtr_res.matched);
    CHECK(rtr_res.signals.empty());

    // PayloadTooShort for matched selector (2 bytes < 4 bytes).
    const std::array<std::uint8_t, 2> short_ext{0x01, 0x42};
    const auto short_res = reg.decode_raw(RawFrameInput{
        .network = "CAN1", .can_id = 0x123, .extended = true, .data = short_ext});
    CHECK(short_res.matched && short_res.status == DecodeStatus::PayloadTooShort && short_res.signals.empty());
    CHECK_EQ(short_res.expected_length.value(), std::uint32_t{4});

    // Empty payload too short even to read selector -> PayloadTooShort, unmatched.
    const auto empty_ext = reg.decode_raw(RawFrameInput{
        .network = "CAN1", .can_id = 0x123, .extended = true, .data = {}});
    CHECK(!empty_ext.matched && empty_ext.status == DecodeStatus::PayloadTooShort && empty_ext.signals.empty());

    // Selector mismatch on extended 0x123 -> Unmatched.
    const std::array<std::uint8_t, 4> wrong_sel{0x02, 0x42, 0x00, 0x00};
    const auto mismatch_ext = reg.decode_raw(RawFrameInput{
        .network = "CAN1", .can_id = 0x123, .extended = true, .data = wrong_sel});
    CHECK(!mismatch_ext.matched && mismatch_ext.status == DecodeStatus::Unmatched);
}

TEST_CASE(decode_physical_overflow_and_to_json_non_finite_resilience)
{
    CodecRegistry reg;
    const std::string def = R"json({
        "schema_version": 1,
        "messages": [{
            "name": "HugeScale",
            "kind": "raw",
            "can_id": 5,
            "extended": false,
            "length": 1,
            "signals": [
                {"name": "overflow_sig", "start_bit": 0, "length": 8, "scale": 1e308, "offset": 0.0}
            ]
        }]
    })json";
    CHECK(reg.register_json("CAN1", "huge-1", "huge.dbc", def).ok);

    // raw = 2 -> 2.0 * 1e308 overflows to +Inf -> physical must be nullopt and JSON must emit null.
    const std::array<std::uint8_t, 1> bytes{2};
    const auto res = reg.decode_raw(RawFrameInput{.network = "CAN1", .can_id = 5, .extended = false, .data = bytes});
    CHECK(res.status == DecodeStatus::Decoded);
    CHECK_EQ(res.signals.size(), std::size_t{1});
    CHECK(res.signals[0].state == SignalState::Valid);
    CHECK(!res.signals[0].physical.has_value());

    const std::string overflow_json = to_json(res);
    CHECK(overflow_json.find(R"("physical":null)") != std::string::npos);
    const auto parsed_overflow = parse_json(overflow_json);
    CHECK(parsed_overflow.ok());
    CHECK((*parsed_overflow.value->as_object()->find("signals")->as_array())[0].as_object()->find("physical")->is_null());

    // Direct to_json resilience if a manually populated DecodeResult contains NaN / +Inf / -Inf.
    DecodeResult synthetic{};
    synthetic.kind = MatchKind::Raw;
    synthetic.network = "CAN1";
    synthetic.matched = true;
    synthetic.status = DecodeStatus::Decoded;
    synthetic.signals.push_back(DecodedSignal{
        .name = "nan_sig",
        .physical = std::numeric_limits<double>::quiet_NaN(),
        .scale = std::numeric_limits<double>::infinity(),
        .offset = -std::numeric_limits<double>::infinity(),
    });
    const auto parsed_synth = parse_json(to_json(synthetic));
    CHECK(parsed_synth.ok());
    const auto* s0 = (*parsed_synth.value->as_object()->find("signals")->as_array())[0].as_object();
    CHECK(s0->find("physical")->is_null());
    CHECK(s0->find("scale")->is_null());
    CHECK(s0->find("offset")->is_null());
}

TEST_CASE(decode_pgn_hex_min_4_digits_and_5_digit_dp)
{
    CodecRegistry reg;
    const std::string def = R"json({
        "schema_version": 1,
        "messages": [
            {
                "name": "AddrClaim",
                "kind": "j1939",
                "pgn": 238,
                "length": 1,
                "signals": [{"name": "a", "start_bit": 0, "length": 8}]
            },
            {
                "name": "PropBDP1",
                "kind": "j1939",
                "pgn": 130848,
                "length": 1,
                "signals": [{"name": "b", "start_bit": 0, "length": 8}]
            }
        ]
    })json";
    // Note: 238 (0x00EE) is PDU1 (PF=0x00, PS=0xEE) so invalid; use 0x0000 (0) and 0x0100 (256) and 0x1FF20 (130848).
    const std::string valid_def = R"json({
        "schema_version": 1,
        "messages": [
            {
                "name": "LowPgn",
                "kind": "j1939",
                "pgn": 256,
                "length": 1,
                "signals": [{"name": "a", "start_bit": 0, "length": 8}]
            },
            {
                "name": "PropBDP1",
                "kind": "j1939",
                "pgn": 130848,
                "length": 1,
                "signals": [{"name": "b", "start_bit": 0, "length": 8}]
            }
        ]
    })json";
    (void)def;
    CHECK(reg.register_json("CAN1", "pgn-fmt", "pgn.json", valid_def).ok);

    const std::array<std::uint8_t, 1> payload{0x12};
    const auto r_low = reg.decode_j1939(J1939MessageInput{.network = "CAN1", .pgn = 0x0100, .sa = 0, .data = payload});
    const auto j_low = parse_json(to_json(r_low));
    CHECK(j_low.ok());
    CHECK(*j_low.value->as_object()->find("definition")->as_object()->find("pgn_hex")->as_string() == "0x0100");

    const auto r_dp1 = reg.decode_j1939(J1939MessageInput{.network = "CAN1", .pgn = 0x1FF20, .sa = 0, .data = payload});
    const auto j_dp1 = parse_json(to_json(r_dp1));
    CHECK(j_dp1.ok());
    CHECK(*j_dp1.value->as_object()->find("definition")->as_object()->find("pgn_hex")->as_string() == "0x1FF20");

    // Schema error for PDU1 non-zero PS formats 4-digit PGN (not 5-digit 0x000EE).
    const auto bad = parse_definition_json(def, "bad.json");
    CHECK(!bad.ok());
    CHECK(bad.error.find("0x00EE") != std::string::npos);
    CHECK(bad.error.find("0x000EE") == std::string::npos);
}
