// SPDX-License-Identifier: MIT
//
// Unit tests for pure C++ Vector DBC parser (parse_dbc_to_document) and parity with
// python/vehicle_sil_control/dbc_convert.py.
#include "test_harness.hpp"
#include "vehicle_sil/can_codec/can_codec.hpp"
#include "vehicle_sil/can_codec/dbc_parser.hpp"
#include "vehicle_sil/json/json_reader.hpp"

#include <array>
#include <cmath>
#include <cstdint>
#include <fstream>
#include <limits>
#include <sstream>
#include <string>
#include <string_view>
#include <vector>

using namespace vehicle_sil::can_codec;
using vehicle_sil::j1939::codec::ByteOrder;
using vehicle_sil::j1939::codec::SignalState;

// Standard/extended raw + J1939 Auto/Raw parity covered by `dbc_shared_corpus` (corpus_dbc.json).
TEST_CASE(dbc_j1939_wildcards_vframe_string_and_forced_j1939_mode)
{
    const std::uint32_t pdu1_wild_da = 0x80000000u | 0x18EFFF80u;
    const std::uint32_t str_vframe_id = 0x80000000u | 0x18FEF1FFu;
    const std::string dbc =
        "VERSION \"\"\n"
        "BO_ " + std::to_string(pdu1_wild_da) + " PropAAll: 8 Controller\n"
        " SG_ Cmd : 0|8@1+ (1,0) [0|0] \"\" Vector__XXX\n\n"
        "BO_ " + std::to_string(str_vframe_id) + " CCVS: 8 Engine\n"
        " SG_ VehSpeed : 8|16@1+ (0.00390625,0) [0|250.99609375] \"km/h\" Vector__XXX\n\n"
        "BA_DEF_DEF_ \"ProtocolType\" \"J1939\";\n"
        "BA_ \"VFrameFormat\" BO_ " + std::to_string(str_vframe_id) + " \"J1939PG\";\n";

    const auto parsed = parse_dbc_to_document(dbc, "j1939.dbc", DbcMode::Auto);
    CHECK(parsed.ok());
    CHECK_EQ(parsed.document->messages.size(), std::size_t{2});

    const auto& m0 = parsed.document->messages[0];
    CHECK(m0.kind == MatchKind::J1939);
    CHECK_EQ(m0.pgn, std::uint32_t{0xEF00u});
    CHECK(m0.sa == std::optional<std::uint8_t>{0x80u});
    CHECK(!m0.da.has_value());

    const auto& m1 = parsed.document->messages[1];
    CHECK(m1.kind == MatchKind::J1939);
    CHECK_EQ(m1.pgn, std::uint32_t{0xFEF1u});
    CHECK(!m1.sa.has_value());
    CHECK(!m1.da.has_value());

    const std::string ext_no_attr =
        "BO_ " + std::to_string(0x80000000u | 0x18F00400u) + " NoAttr: 8 ECU\n"
        " SG_ S : 0|8@1+ (1,0) [0|0] \"\" ECU\n";
    const auto forced_j1939 = parse_dbc_to_document(ext_no_attr, "noattr.dbc", DbcMode::J1939);
    CHECK(forced_j1939.ok());
    CHECK(forced_j1939.document->messages[0].kind == MatchKind::J1939);
    CHECK_EQ(forced_j1939.document->messages[0].pgn, std::uint32_t{0xF004u});
    CHECK(forced_j1939.document->messages[0].sa == std::optional<std::uint8_t>{0x00u});

    const auto std_rejected = parse_dbc_to_document(
        "BO_ 256 StdMsg: 8 ECU\n SG_ A : 0|8@1+ (1,0) [0|0] \"\" ECU\n", "std.dbc", DbcMode::J1939);
    CHECK(!std_rejected.ok());
    CHECK(std_rejected.error.find("std.dbc:1:") != std::string::npos);
    CHECK(std_rejected.error.find("mode='j1939'") != std::string::npos);
}

TEST_CASE(dbc_numeric_val_entries_and_exact_decimal_bounds)
{
    const std::string dbc =
        "BO_ 256 Precision: 8 ECU\n"
        " SG_ DecThird : 0|8@1+ (0.1,0) [0|0.3] \"V\" ECU\n"
        " SG_ ScaledVal : 8|8@1+ (0.5,-40) [-40|87.5] \"C\" ECU\n"
        " SG_ SignedVal : 16|8@1- (1,0) [0|0] \"\" ECU\n"
        " SG_ EmptyDesc : 24|4@1+ (1,0) [0|0] \"\" ECU\n"
        "VAL_ 256 ScaledVal 0 \"Cold\" 80 \"ZeroC\" ;\n"
        "VAL_ 256 SignedVal -128 \"MinSigned\" 0 \"Zero\" 127 \"MaxSigned\" ;\n"
        "VAL_ 256 EmptyDesc 0 \"\" 2 \"Two\" ;\n";

    const auto parsed = parse_dbc_to_document(dbc, "prec.dbc");
    CHECK(parsed.ok());
    const auto& sigs = parsed.document->messages[0].signals;

    // Exact decimal arithmetic: 0.3 / 0.1 == 3 (NOT 2 from IEEE-754 floor(2.9999999999999996)).
    CHECK_EQ(sigs[0].layout.raw_min, std::uint64_t{0});
    CHECK_EQ(sigs[0].layout.raw_max, std::uint64_t{3});

    // VAL_ on a scaled numeric signal keeps SignalKind::Numeric while attaching enumerators.
    CHECK(sigs[1].kind == SignalKind::Numeric);
    CHECK_EQ(sigs[1].layout.raw_min, std::uint64_t{0});
    CHECK_EQ(sigs[1].layout.raw_max, std::uint64_t{255});
    CHECK_EQ(sigs[1].enumerators.size(), std::size_t{2});
    CHECK(sigs[1].enumerators[0].name == "Cold" && sigs[1].enumerators[0].value == 0);
    CHECK(sigs[1].enumerators[1].name == "ZeroC" && sigs[1].enumerators[1].value == 80);

    // VAL_ on a signed signal stays SignalKind::Numeric and sorts by signed value.
    CHECK(sigs[2].kind == SignalKind::Numeric);
    CHECK_EQ(sigs[2].enumerators.size(), std::size_t{3});
    CHECK(sigs[2].enumerators[0].name == "MinSigned");
    CHECK_EQ(static_cast<std::int64_t>(sigs[2].enumerators[0].value), std::int64_t{-128});
    CHECK(sigs[2].enumerators[1].name == "Zero" && sigs[2].enumerators[1].value == 0);
    CHECK(sigs[2].enumerators[2].name == "MaxSigned" && sigs[2].enumerators[2].value == 127);

    // Empty VAL_ description gets fallback "value_<raw>".
    CHECK(sigs[3].kind == SignalKind::Enum);
    CHECK_EQ(sigs[3].enumerators.size(), std::size_t{2});
    CHECK(sigs[3].enumerators[0].name == "value_0" && sigs[3].enumerators[0].value == 0);
    CHECK(sigs[3].enumerators[1].name == "Two" && sigs[3].enumerators[1].value == 2);
}

TEST_CASE(dbc_rejects_multiplexing_and_float_with_line_numbers)
{
    // Standard multiplexing (M / m0).
    {
        const std::string dbc_mux =
            "\nBO_ 512 MuxMsg: 8 ECU\n"
            " SG_ MuxSwitch M : 0|8@1+ (1,0) [0|0] \"\" ECU\n"
            " SG_ SigA m0 : 8|8@1+ (1,0) [0|0] \"\" ECU\n";
        const auto r = parse_dbc_to_document(dbc_mux, "mux.dbc");
        CHECK(!r.ok());
        CHECK(r.error.find("mux.dbc:3:") != std::string::npos);
        CHECK(r.error.find("MuxMsg") != std::string::npos);
        CHECK(r.error.find("MuxSwitch") != std::string::npos);
        CHECK(r.error.find("multiplexing") != std::string::npos);
        CHECK(r.error.find("selector") != std::string::npos);
    }

    // Nested multiplexing (m0M).
    {
        const std::string dbc_m0m =
            "BO_ 512 NestedMux: 8 ECU\r\n"
            " SG_ SubMux m0M : 0|8@1+ (1,0) [0|0] \"\" ECU\r\n";
        const auto r = parse_dbc_to_document(dbc_m0m, "m0m.dbc");
        CHECK(!r.ok());
        CHECK(r.error.find("m0m.dbc:2:") != std::string::npos);
        CHECK(r.error.find("NestedMux") != std::string::npos);
        CHECK(r.error.find("SubMux") != std::string::npos);
    }

    // Extended multiplexing (SG_MUL_VAL_).
    {
        const std::string dbc_ext_mux =
            "BO_ 512 ExtMuxMsg: 8 ECU\n"
            " SG_ SigA : 0|8@1+ (1,0) [0|0] \"\" ECU\n"
            "SG_MUL_VAL_ 512 SigA MuxSwitch 0-3;\n";
        const auto r = parse_dbc_to_document(dbc_ext_mux, "ext_mux.dbc");
        CHECK(!r.ok());
        CHECK(r.error.find("ext_mux.dbc:3:") != std::string::npos);
        CHECK(r.error.find("ExtMuxMsg") != std::string::npos);
        CHECK(r.error.find("SigA") != std::string::npos);
        CHECK(r.error.find("SG_MUL_VAL_") != std::string::npos);
    }

    // SIG_VALTYPE_ 1 (float) and 2 (double) rejected; 0 (integer) accepted.
    {
        const std::string dbc_float =
            "BO_ 512 FloatMsg: 8 ECU\n"
            " SG_ FloatSig : 0|32@1- (1,0) [0|0] \"\" ECU\n"
            "SIG_VALTYPE_ 512 FloatSig : 1;\n";
        const auto r = parse_dbc_to_document(dbc_float, "float.dbc");
        CHECK(!r.ok());
        CHECK(r.error.find("float.dbc:3:") != std::string::npos);
        CHECK(r.error.find("FloatMsg") != std::string::npos);
        CHECK(r.error.find("FloatSig") != std::string::npos);
        CHECK(r.error.find("float") != std::string::npos);
    }
    {
        const std::string dbc_double =
            "BO_ 512 DoubleMsg: 8 ECU\n"
            " SG_ D : 0|64@1- (1,0) [0|0] \"\" ECU\n"
            "SIG_VALTYPE_ 512 D : 2;\n";
        const auto r = parse_dbc_to_document(dbc_double, "double.dbc");
        CHECK(!r.ok());
        CHECK(r.error.find("double.dbc:3:") != std::string::npos);
        CHECK(r.error.find("DoubleMsg") != std::string::npos);
        CHECK(r.error.find("double") != std::string::npos);
    }
    {
        const std::string dbc_int_vt =
            "BO_ 512 IntMsg: 8 ECU\n"
            " SG_ I : 0|16@1- (1,0) [0|0] \"\" ECU\n"
            "SIG_VALTYPE_ 512 I : 0;\n";
        CHECK(parse_dbc_to_document(dbc_int_vt, "int.dbc").ok());
    }
}

TEST_CASE(dbc_rejects_reserved_ids_syntax_bounds_and_overlaps)
{
    // Reserved bits 29/30 rejected.
    for (const std::uint32_t bad_id : {0x20000001u, 0x40000000u, 0x60000123u, 0xA0000123u})
    {
        const std::string dbc = "BO_ " + std::to_string(bad_id) + " BadIdMsg: 8 ECU\n"
                                " SG_ Sig : 0|8@1+ (1,0) [0|0] \"\" ECU\n";
        const auto r = parse_dbc_to_document(dbc, "bad_id.dbc");
        CHECK(!r.ok());
        CHECK(r.error.find("bad_id.dbc:1:") != std::string::npos);
        CHECK(r.error.find("BadIdMsg") != std::string::npos);
    }

    // Standard ID > 0x7FF rejected.
    CHECK(!parse_dbc_to_document("BO_ 2048 BadStd: 8 ECU\n", "bad.dbc").ok());

    // Zero scale rejected with line number.
    {
        const auto r = parse_dbc_to_document("BO_ 256 Bad: 8 ECU\n SG_ S : 0|8@1+ (0,0) [0|0] \"\" ECU\n", "z.dbc");
        CHECK(!r.ok());
        CHECK(r.error.find("z.dbc:2:") != std::string::npos);
        CHECK(r.error.find("scale") != std::string::npos);
    }

    // Overlapping signals rejected with line number.
    {
        const auto r = parse_dbc_to_document(
            "BO_ 256 Bad: 8 ECU\n SG_ A : 0|8@1+ (1,0) [0|0] \"\" ECU\n SG_ B : 4|8@1+ (1,0) [0|0] \"\" ECU\n",
            "ov.dbc");
        CHECK(!r.ok());
        CHECK(r.error.find("ov.dbc:3:") != std::string::npos);
        CHECK(r.error.find("overlaps") != std::string::npos);
    }

    // Empty raw range rejected.
    {
        const auto r = parse_dbc_to_document(
            "BO_ 256 Bad: 8 ECU\n SG_ S : 0|8@1+ (1,0) [0.2|0.8] \"\" ECU\n", "empty.dbc");
        CHECK(!r.ok());
        CHECK(r.error.find("empty.dbc:2:") != std::string::npos);
    }

    // Out-of-range VAL_ entry rejected.
    {
        const auto r = parse_dbc_to_document(
            "BO_ 256 Bad: 8 ECU\n SG_ S : 0|4@1+ (1,0) [0|0] \"\" ECU\nVAL_ 256 S 16 \"TooBig\" ;\n", "val.dbc");
        CHECK(!r.ok());
        CHECK(r.error.find("val.dbc:3:") != std::string::npos);
    }

    // SG_ outside BO_ rejected.
    {
        const auto r = parse_dbc_to_document("SG_ Orphan : 0|8@1+ (1,0) [0|0] \"\" ECU\n", "orphan.dbc");
        CHECK(!r.ok());
        CHECK(r.error.find("orphan.dbc:1:") != std::string::npos);
    }

    // Overflowing / underflowing numbers rejected.
    CHECK(!parse_dbc_to_document("BO_ 256 B: 8 E\n SG_ S : 0|8@1+ (1e400,0) [0|0] \"\" E\n", "num.dbc").ok());
    CHECK(!parse_dbc_to_document("BO_ 256 B: 8 E\n SG_ S : 0|8@1+ (1e-400,0) [0|0] \"\" E\n", "num.dbc").ok());

    // Duplicate BO_ raw_id (different message names) rejected with line number rather than overwriting by_raw_id.
    {
        const std::string dup_std =
            "BO_ 256 FirstMsg: 8 ECU\n"
            " SG_ A : 0|8@1+ (1,0) [0|0] \"\" ECU\n"
            "BO_ 256 SecondMsg: 8 ECU\n"
            " SG_ B : 0|8@1+ (1,0) [0|0] \"\" ECU\n"
            "CM_ BO_ 256 \"Ambiguous comment\";\n";
        const auto r = parse_dbc_to_document(dup_std, "dup_id.dbc");
        CHECK(!r.ok());
        CHECK(r.error.find("dup_id.dbc:3:") != std::string::npos);
        CHECK(r.error.find("SecondMsg") != std::string::npos);
        CHECK(r.error.find("FirstMsg") != std::string::npos);
        CHECK(r.error.find("duplicate CAN ID") != std::string::npos);
    }
    {
        const std::string ext_id = std::to_string(0x80000000u | 0x18F00400u);
        const std::string dup_ext =
            "BO_ " + ext_id + " ExtA: 8 ECU\n"
            "BO_ " + ext_id + " ExtB: 8 ECU\n";
        const auto r = parse_dbc_to_document(dup_ext, "dup_ext.dbc");
        CHECK(!r.ok());
        CHECK(r.error.find("dup_ext.dbc:2:") != std::string::npos);
        CHECK(r.error.find("ExtB") != std::string::npos);
        CHECK(r.error.find("ExtA") != std::string::npos);
    }
    // Standard 0x100 (raw_id 256) and Extended 0x100 (raw_id 0x80000100) have distinct raw_ids and coexist.
    {
        const std::string std_and_ext =
            "BO_ 256 Std100: 8 ECU\n"
            " SG_ A : 0|8@1+ (1,0) [0|0] \"\" ECU\n"
            "BO_ " + std::to_string(0x80000000u | 256u) + " Ext100: 8 ECU\n"
            " SG_ B : 0|8@1+ (1,0) [0|0] \"\" ECU\n";
        const auto r = parse_dbc_to_document(std_and_ext, "coexist.dbc");
        CHECK(r.ok());
        CHECK_EQ(r.document->messages.size(), std::size_t{2});
    }
}

TEST_CASE(dbc_tabs_utf8_bom_crlf_escapes_and_cp1252_fallback)
{
    // Tab-delimited DBC.
    {
        const std::string tab_dbc =
            "VERSION \"\"\n"
            "BO_\t256\tTabMsg:\t8\tECU\n"
            "\tSG_\tSpeed\t:\t0|16@1+\t(0.125,0)\t[0|8000]\t\"rpm\"\tCab\n"
            "VAL_\t256\tSpeed\t0\t\"Idle\"\t;\n"
            "CM_\tBO_\t256\t\"Tab comment\";\n"
            "BA_\t\"SPN\"\tSG_\t256\tSpeed\t190;\n";
        const auto r = parse_dbc_to_document(tab_dbc, "tab.dbc");
        CHECK(r.ok());
        CHECK_EQ(r.document->messages.size(), std::size_t{1});
        CHECK(r.document->messages[0].name == "TabMsg");
        CHECK(r.document->messages[0].comment == "Tab comment");
        CHECK(r.document->messages[0].signals[0].spn == std::optional<std::uint32_t>{190u});
    }

    // UTF-8 BOM + CRLF + escaped quotes & backslashes.
    {
        const std::string bom_crlf_dbc =
            "\xEF\xBB\xBF"
            "BO_ 256 BomMsg: 8 ECU\r\n"
            " SG_ Mode : 0|8@1+ (1,0) [0|0] \"\" ECU\r\n"
            "VAL_ 256 Mode 0 \"Say \\\"Hi\\\"\" 1 \"Back\\\\slash\" ;\r\n"
            "CM_ BO_ 256 \"Msg \\\"quoted\\\" comment\";\r\n"
            "CM_ SG_ 256 Mode \"Sig \\\"quoted\\\"\";\r\n";
        const auto r = parse_dbc_to_document(bom_crlf_dbc, "bom.dbc");
        CHECK(r.ok());
        const auto& m = r.document->messages[0];
        CHECK(m.name == "BomMsg");
        CHECK(m.comment == "Msg \"quoted\" comment");
        CHECK(m.signals[0].comment == "Sig \"quoted\"");
        CHECK_EQ(m.signals[0].enumerators.size(), std::size_t{2});
        CHECK(m.signals[0].enumerators[0].name == "Say \"Hi\"");
        CHECK(m.signals[0].enumerators[1].name == "Back\\slash");
    }

    // Windows-1252 fallback (0xB0 'C' -> UTF-8 "°C").
    {
        const std::string cp1252_dbc =
            "BO_ 256 TempMsg: 8 ECU\n"
            " SG_ Temp : 0|8@1+ (1,-40) [-40|215] \"\xB0"
            "C\" ECU\n";
        const auto r = parse_dbc_to_document(cp1252_dbc, "latin.dbc");
        CHECK(r.ok());
        CHECK(r.document->messages[0].signals[0].unit == "\xC2\xB0" "C");
    }
}

TEST_CASE(dbc_end_to_end_register_introspect_and_decode)
{
    const std::uint32_t eec1_id = 0x80000000u | 0x18F00400u;
    const std::string dbc =
        "VERSION \"\"\n"
        "BO_ 256 RawMotor: 8 ECU\n"
        " SG_ BigSigned : 7|16@0- (0.5,0) [-1000|1000] \"Nm\" ECU\n"
        " SG_ State : 16|2@1+ (1,0) [0|0] \"\" ECU\n"
        "BO_ " + std::to_string(eec1_id) + " EEC1: 8 Engine\n"
        " SG_ EngineSpeed : 24|16@1+ (0.125,0) [0|8031.875] \"rpm\" Vector__XXX\n"
        "VAL_ 256 State 0 \"Idle\" 1 \"Active\" ;\n"
        "BA_ \"VFrameFormat\" BO_ " + std::to_string(eec1_id) + " 3;\n"
        "BA_ \"SPN\" SG_ " + std::to_string(eec1_id) + " EngineSpeed 190;\n";

    auto parsed = parse_dbc_to_document(dbc, "powertrain.dbc");
    CHECK(parsed.ok());

    CodecRegistry reg;
    const auto reg_res = reg.register_document("CAN1", "pt-dbc", "powertrain.dbc", std::move(*parsed.document));
    CHECK(reg_res.ok);
    CHECK_EQ(reg_res.source->raw_count, std::size_t{1});
    CHECK_EQ(reg_res.source->j1939_count, std::size_t{1});

    // Introspection finds both messages cleanly.
    CHECK_EQ(reg.list_messages("CAN1").size(), std::size_t{2});
    const auto eec1_matches = reg.find_messages_by_name("CAN1", "EEC1");
    CHECK_EQ(eec1_matches.size(), std::size_t{1});
    CHECK(eec1_matches[0].filename == "powertrain.dbc");
    CHECK_EQ(eec1_matches[0].definition.pgn, std::uint32_t{0xF004u});
    CHECK(eec1_matches[0].definition.sa == std::optional<std::uint8_t>{0x00u});

    // Decode Raw Motorola signed -20 (0xFFEC -> bytes 0xFF, 0xEC) * 0.5 = -10.0 Nm, State = 1 ("Active").
    const std::array<std::uint8_t, 8> raw_bytes{0xFF, 0xEC, 0x01, 0, 0, 0, 0, 0};
    const auto dec_raw = reg.decode_raw(RawFrameInput{.network = "CAN1", .can_id = 256, .extended = false, .data = raw_bytes});
    CHECK(dec_raw.status == DecodeStatus::Decoded);
    CHECK_EQ(dec_raw.signals.size(), std::size_t{2});
    CHECK(dec_raw.signals[0].state == SignalState::Valid);
    CHECK(dec_raw.signals[0].physical.has_value());
    CHECK_EQ(*dec_raw.signals[0].physical, -10.0);
    CHECK(dec_raw.signals[1].state == SignalState::Valid);
    CHECK(dec_raw.signals[1].enum_name == std::optional<std::string>{"Active"});

    // Decode J1939 EEC1 speed: 0x1F40 = 8000 -> 1000.0 rpm.
    const std::array<std::uint8_t, 8> j1939_bytes{0, 0, 0, 0x40, 0x1F, 0, 0, 0};
    const auto dec_j1939 = reg.decode_j1939(J1939MessageInput{.network = "CAN1", .pgn = 0xF004u, .sa = 0x00u, .data = j1939_bytes});
    CHECK(dec_j1939.status == DecodeStatus::Decoded);
    CHECK(dec_j1939.signals[0].physical.has_value());
    CHECK_EQ(*dec_j1939.signals[0].physical, 1000.0);
}

TEST_CASE(dbc_edge_cases_vframe_override_64bit_val_semicolons_and_length_limits)
{
    // 1. VFrameFormat != 3 overrides ProtocolType "J1939" -> stays Raw; explicit ProtocolType overrides BA_DEF_DEF_.
    {
        const std::uint32_t ext_id = 0x80000000u | 0x18F00400u;
        const std::string dbc =
            "BO_ " + std::to_string(ext_id) + " OverrideRaw: 8 ECU\n"
            " SG_ A : 0|8@1+ (1,0) [0|0] \"\" ECU\n"
            "BA_DEF_DEF_ \"ProtocolType\" \"J1939\";\n"
            "BA_ \"ProtocolType\" \"J1939\";\n"
            "BA_ \"VFrameFormat\" BO_ " + std::to_string(ext_id) + " 1;\n";
        const auto r = parse_dbc_to_document(dbc, "override.dbc", DbcMode::Auto);
        CHECK(r.ok());
        CHECK(r.document->messages[0].kind == MatchKind::Raw);
        CHECK(r.document->messages[0].extended);
        CHECK_EQ(r.document->messages[0].can_id, std::uint32_t{0x18F00400u});
    }
    {
        const std::uint32_t ext_id = 0x80000000u | 0x18F00400u;
        const std::string dbc =
            "BO_ " + std::to_string(ext_id) + " ExplicitCan: 8 ECU\n"
            " SG_ A : 0|8@1+ (1,0) [0|0] \"\" ECU\n"
            "BA_DEF_DEF_ \"ProtocolType\" \"J1939\";\n"
            "BA_ \"ProtocolType\" \"CAN\";\n";
        const auto r = parse_dbc_to_document(dbc, "explicit_can.dbc", DbcMode::Auto);
        CHECK(r.ok());
        CHECK(r.document->messages[0].kind == MatchKind::Raw);
    }

    // 2. Scientific notation, fractional non-exact bounds (positive & negative scale),
    //    64-bit signed/unsigned VAL_ extremes, and semicolons inside quoted VAL_/CM_ strings.
    {
        const std::string dbc =
            "BO_ 300 EdgeMath: 24 ECU\n"
            " SG_ Sci : 0|16@1- (1e-2,-1.5e1) [-1.5e1|3e1] \"m/s\" ECU\n"
            " SG_ PosTight : 16|8@1+ (0.3,0) [0.1|0.7] \"\" ECU\n"
            " SG_ NegTight : 24|8@1+ (-0.3,10) [9.2|9.8] \"\" ECU\n"
            " SG_ SemiMode : 32|4@1+ (1,0) [0|0] \"\" ECU\n"
            " SG_ S64 : 64|64@1- (1,0) [-9223372036854775808|9223372036854775807] \"\" ECU\n"
            " SG_ U64 : 128|64@1+ (1,0) [0|18446744073709551615] \"\" ECU\n"
            "VAL_ 300 SemiMode 0 \"A;B\" 1 \"C;D\" ;\n"
            "VAL_ 300 S64 -9223372036854775808 \"Min64\" 9223372036854775807 \"Max64\" ;\n"
            "VAL_ 300 U64 0 \"Zero\" 18446744073709551615 \"MaxU64\" ;\n"
            "CM_ BO_ 300 \"Semi; inside; comment\";\n";
        const auto r = parse_dbc_to_document(dbc, "edge_math.dbc");
        CHECK(r.ok());
        const auto& m = r.document->messages[0];
        CHECK(m.comment == "Semi; inside; comment");
        CHECK_EQ(static_cast<std::int64_t>(m.signals[0].layout.raw_min), std::int64_t{0});
        CHECK_EQ(static_cast<std::int64_t>(m.signals[0].layout.raw_max), std::int64_t{4500});
        CHECK_EQ(m.signals[1].layout.raw_min, std::uint64_t{1});
        CHECK_EQ(m.signals[1].layout.raw_max, std::uint64_t{2});
        CHECK_EQ(m.signals[2].layout.raw_min, std::uint64_t{1});
        CHECK_EQ(m.signals[2].layout.raw_max, std::uint64_t{2});
        CHECK(m.signals[3].kind == SignalKind::Enum);
        CHECK(m.signals[3].enumerators[0].name == "A;B");
        CHECK(m.signals[3].enumerators[1].name == "C;D");
        CHECK_EQ(static_cast<std::int64_t>(m.signals[4].layout.raw_min), (std::numeric_limits<std::int64_t>::min)());
        CHECK_EQ(static_cast<std::int64_t>(m.signals[4].layout.raw_max), (std::numeric_limits<std::int64_t>::max)());
        CHECK_EQ(m.signals[4].enumerators.size(), std::size_t{2});
        CHECK_EQ(m.signals[5].layout.raw_max, (std::numeric_limits<std::uint64_t>::max)());
        CHECK_EQ(m.signals[5].enumerators[1].value, (std::numeric_limits<std::uint64_t>::max)());
    }

    // 3. Length limits: 0-byte empty message OK; Raw > 64 rejected; J1939 1785 OK, 1786 rejected.
    CHECK(parse_dbc_to_document("BO_ 256 Empty: 0 ECU\n", "empty0.dbc").ok());
    CHECK(!parse_dbc_to_document("BO_ 256 EmptyWithSig: 0 ECU\n SG_ A : 0|1@1+ (1,0) [0|0] \"\" ECU\n", "empty1.dbc").ok());
    CHECK(!parse_dbc_to_document("BO_ 256 TooLongRaw: 65 ECU\n", "raw65.dbc", DbcMode::Raw).ok());
    const std::string j_id = std::to_string(0x80000000u | 0x18F00400u);
    CHECK(parse_dbc_to_document("BO_ " + j_id + " MaxTp: 1785 ECU\n", "tp1785.dbc", DbcMode::J1939).ok());
    CHECK(!parse_dbc_to_document("BO_ " + j_id + " OverTp: 1786 ECU\n", "tp1786.dbc", DbcMode::J1939).ok());

    // 4. Invalid SPN rejected with line number; independent-message SIG_VALTYPE_/SG_MUL_VAL_ skipped.
    {
        const auto bad_spn = parse_dbc_to_document(
            "BO_ 256 M: 8 ECU\n SG_ S : 0|8@1+ (1,0) [0|0] \"\" ECU\nBA_ \"SPN\" SG_ 256 S -5;\n", "spn.dbc");
        CHECK(!bad_spn.ok());
        CHECK(bad_spn.error.find("spn.dbc:3:") != std::string::npos);
    }
    {
        const std::string indep_only =
            "BO_ 3221225472 VECTOR__INDEPENDENT_SIG_MSG: 0 Vector__XXX\n"
            " SG_ OrphanFloat : 0|32@1- (1,0) [0|0] \"\" Vector__XXX\n"
            "SIG_VALTYPE_ 3221225472 OrphanFloat : 1;\n"
            "SG_MUL_VAL_ 3221225472 OrphanFloat Mux 0-1;\n";
        const auto r = parse_dbc_to_document(indep_only, "indep.dbc");
        CHECK(r.ok());
        CHECK(r.document->messages.empty());
    }
}

TEST_CASE(dbc_encoding_rejects_cp1252_undefined_bytes_and_accepts_utf8_and_cp1252)
{
    // All 5 Windows-1252 undefined bytes (0x81, 0x8D, 0x8F, 0x90, 0x9D) must be rejected as invalid encoding.
    for (const unsigned char bad_byte : {0x81u, 0x8Du, 0x8Fu, 0x90u, 0x9Du})
    {
        std::string dbc =
            "VERSION \"\"\n"
            "BO_ 256 Engine: 8 ECU\n"
            " SG_ Rpm : 0|16@1+ (1,0) [0|8000] \"rpm\" Vector__XXX\n"
            "CM_ BO_ 256 \"bad ";
        dbc.push_back(static_cast<char>(bad_byte));
        dbc += " byte\";\n";
        const auto r = parse_dbc_to_document(dbc, "bad_cp1252.dbc");
        CHECK(!r.ok());
        CHECK(r.error.find("invalid encoding") != std::string::npos);
    }

    // Realistic Japanese CP932 / Shift-JIS DBC ("エンジン回転数・制御信号" + "℃") contains 0x81 and 0x90 -> rejected.
    {
        std::string cp932_dbc =
            "VERSION \"\"\n"
            "BO_ 256 Engine: 8 ECU\n"
            " SG_ Temp : 0|16@1+ (1,0) [0|200] \"\x81\x8E\" Vector__XXX\n"
            "CM_ BO_ 256 \"\x83\x47\x83\x93\x83\x57\x83\x93\x89\xF1\x93\x5D\x90\x94\x81\x45\x90\xA7\x8C\xE4\x90\x4D\x8D\x86\";\n";
        const auto r = parse_dbc_to_document(cp932_dbc, "japanese_cp932.dbc");
        CHECK(!r.ok());
        CHECK(r.error.find("invalid encoding") != std::string::npos);
    }

    // Valid UTF-8 Japanese DBC (including continuation byte 0x81 in U+FF01 '！' and UTF-8 BOM) -> accepted.
    {
        const std::string utf8_dbc =
            "\xEF\xBB\xBF"
            "VERSION \"\"\n"
            "BO_ 256 Engine: 8 ECU\n"
            " SG_ Temp : 0|16@1+ (1,0) [0|200] \"℃\" Vector__XXX\n"
            "CM_ BO_ 256 \"エンジン回転数・制御信号！\";\n";
        const auto r = parse_dbc_to_document(utf8_dbc, "japanese_utf8.dbc");
        CHECK(r.ok());
        CHECK_EQ(r.document->messages.size(), std::size_t{1});
        CHECK(r.document->messages[0].comment == "エンジン回転数・制御信号！");
        CHECK(r.document->messages[0].signals[0].unit == "℃");
    }

    // Valid Windows-1252 DBC (degree 0xB0, Euro 0x80, umlaut 0xE4, en-dash 0x96) -> accepted.
    {
        const std::string cp1252_dbc =
            "VERSION \"\"\n"
            "BO_ 256 Climate: 8 ECU\n"
            " SG_ Temp : 0|16@1+ (0.1,-40) [-40|120] \"\xB0" "C\" Vector__XXX\n"
            "CM_ BO_ 256 \"Temperatur \x80 \xE4 \x96 OK\";\n";
        const auto r = parse_dbc_to_document(cp1252_dbc, "valid_cp1252.dbc");
        CHECK(r.ok());
        CHECK_EQ(r.document->messages.size(), std::size_t{1});
        CHECK(r.document->messages[0].signals[0].unit == "°C");
        CHECK(r.document->messages[0].comment == "Temperatur € ä – OK");
    }
}

namespace {

std::string format_dbc_raw_bits(std::uint64_t raw_bits, bool is_signed)
{
    if (is_signed)
    {
        return std::to_string(static_cast<std::int64_t>(raw_bits));
    }
    return std::to_string(raw_bits);
}

DbcMode parse_corpus_dbc_mode(std::string_view mode_str)
{
    if (mode_str == "raw")
    {
        return DbcMode::Raw;
    }
    if (mode_str == "j1939")
    {
        return DbcMode::J1939;
    }
    CHECK(mode_str == "auto");
    return DbcMode::Auto;
}

void check_dbc_document_matches_json(const DefinitionDocument& doc, const vehicle_sil::json::JsonObject& exp)
{
    CHECK(doc.source_name == *exp.find("source_name")->as_string());
    const auto& exp_msgs = *exp.find("messages")->as_array();
    CHECK_EQ(doc.messages.size(), exp_msgs.size());
    for (std::size_t i = 0; i < exp_msgs.size(); ++i)
    {
        const auto& m = doc.messages[i];
        const auto& em = *exp_msgs[i].as_object();
        CHECK(m.name == *em.find("name")->as_string());
        CHECK(to_string(m.kind) == *em.find("kind")->as_string());
        CHECK_EQ(m.length, static_cast<std::uint32_t>(*em.find("length")->as_uint64()));
        CHECK(m.comment == *em.find("comment")->as_string());

        if (m.kind == MatchKind::Raw)
        {
            CHECK_EQ(m.can_id, static_cast<std::uint32_t>(*em.find("can_id")->as_uint64()));
            CHECK_EQ(m.extended, *em.find("extended")->as_bool());
        }
        else
        {
            CHECK_EQ(m.pgn, static_cast<std::uint32_t>(*em.find("pgn")->as_uint64()));
            if (const auto* sa_v = em.find("sa"))
            {
                CHECK(m.sa.has_value());
                CHECK_EQ(*m.sa, static_cast<std::uint8_t>(*sa_v->as_uint64()));
            }
            else
            {
                CHECK(!m.sa.has_value());
            }
            if (const auto* da_v = em.find("da"))
            {
                CHECK(m.da.has_value());
                CHECK_EQ(*m.da, static_cast<std::uint8_t>(*da_v->as_uint64()));
            }
            else
            {
                CHECK(!m.da.has_value());
            }
        }

        const auto& exp_sigs = *em.find("signals")->as_array();
        CHECK_EQ(m.signals.size(), exp_sigs.size());
        for (std::size_t j = 0; j < exp_sigs.size(); ++j)
        {
            const auto& sig = m.signals[j];
            const auto& es = *exp_sigs[j].as_object();
            CHECK(sig.name == *es.find("name")->as_string());
            CHECK_EQ(sig.layout.start_bit, static_cast<std::uint32_t>(*es.find("start_bit")->as_uint64()));
            CHECK_EQ(sig.layout.length, static_cast<std::uint8_t>(*es.find("length")->as_uint64()));
            CHECK(to_string(sig.layout.byte_order) == *es.find("byte_order")->as_string());
            CHECK_EQ(sig.layout.is_signed, *es.find("signed")->as_bool());
            CHECK((sig.kind == SignalKind::Enum ? std::string_view("enum") : std::string_view("numeric")) ==
                  *es.find("kind")->as_string());
            CHECK_EQ(sig.layout.scale, *es.find("scale")->as_double());
            CHECK_EQ(sig.layout.offset, *es.find("offset")->as_double());
            CHECK(format_dbc_raw_bits(sig.layout.raw_min, sig.layout.is_signed) == *es.find("raw_min")->as_string());
            CHECK(format_dbc_raw_bits(sig.layout.raw_max, sig.layout.is_signed) == *es.find("raw_max")->as_string());
            CHECK(sig.unit == *es.find("unit")->as_string());
            CHECK(sig.comment == *es.find("comment")->as_string());
            if (const auto* spn_v = es.find("spn"))
            {
                CHECK(sig.spn.has_value());
                CHECK_EQ(*sig.spn, static_cast<std::uint32_t>(*spn_v->as_uint64()));
            }
            else
            {
                CHECK(!sig.spn.has_value());
            }
            if (const auto* en_v = es.find("enumerators"))
            {
                const auto& arr = *en_v->as_array();
                CHECK_EQ(sig.enumerators.size(), arr.size());
                for (std::size_t k = 0; k < arr.size(); ++k)
                {
                    const auto& eo = *arr[k].as_object();
                    CHECK(sig.enumerators[k].name == *eo.find("name")->as_string());
                    CHECK(format_dbc_raw_bits(sig.enumerators[k].value, sig.layout.is_signed) ==
                          *eo.find("value")->as_string());
                }
            }
            else
            {
                CHECK(sig.enumerators.empty());
            }
        }
    }
}

} // namespace

TEST_CASE(dbc_shared_corpus)
{
    std::ifstream in(VEHICLE_SIL_DBC_CORPUS_PATH, std::ios::binary);
    CHECK(in.is_open());
    std::ostringstream ss;
    ss << in.rdbuf();
    const auto parsed = vehicle_sil::json::parse_json(ss.str());
    CHECK(parsed.ok());
    const auto& root = *parsed.value->as_object();
    const auto& cases = *root.find("cases")->as_array();
    CHECK(!cases.empty());

    for (const auto& entry : cases)
    {
        const auto& c = *entry.as_object();
        const std::string& filename = *c.find("filename")->as_string();
        const DbcMode mode = parse_corpus_dbc_mode(*c.find("mode")->as_string());
        const std::string& dbc_text = *c.find("dbc")->as_string();
        const std::string& expect = *c.find("expect")->as_string();

        const auto res = parse_dbc_to_document(dbc_text, filename, mode);
        if (expect == "ok")
        {
            CHECK(res.ok());
            CHECK(res.document.has_value());
            check_dbc_document_matches_json(*res.document, *c.find("expected")->as_object());
        }
        else
        {
            CHECK(!res.ok());
        }
    }
}

TEST_CASE(dbc_ns_symbol_block_variants_and_line_numbers)
{
    for (const char* header : {"NS_:", "NS_\t:", "NS_  :  "})
    {
        const std::string dbc =
            std::string("VERSION \"\"\n\n") + header +
            "\n\tSG_MUL_VAL_\n\nBS_:\nBU_: ECU\nBO_ 256 OkMsg: 8 ECU\n SG_ Sig : 0|8@1+ (1,0) [0|255] \"\" ECU\n";
        const auto res = parse_dbc_to_document(dbc, "ns_variant.dbc");
        CHECK(res.ok());
        CHECK_EQ(res.document->messages.size(), std::size_t{1});
    }

    const std::string dbc_real =
        "VERSION \"\"\nNS_ :\n\tSG_MUL_VAL_\nBS_:\nBU_: ECU\nBO_ 512 ExtMuxMsg: 8 ECU\n"
        " SG_ SigA : 0|8@1+ (1,0) [0|0] \"\" ECU\nSG_MUL_VAL_ 512 SigA MuxSwitch 0-3;\n";
    const auto rej = parse_dbc_to_document(dbc_real, "ns_real_mux.dbc");
    CHECK(!rej.ok());
    CHECK(rej.error.find("ns_real_mux.dbc:8:") != std::string::npos);
    CHECK(rej.error.find("ExtMuxMsg") != std::string::npos);
    CHECK(rej.error.find("SigA") != std::string::npos);
    CHECK(rej.error.find("SG_MUL_VAL_") != std::string::npos);
    CHECK_EQ(rej.diagnostics.size(), std::size_t{1});
    CHECK_EQ(rej.diagnostics[0].line, std::size_t{8});
}

TEST_CASE(dbc_sig_valtype_multiline_sameline_malformed_and_benign_contexts)
{
    // Exact N03 reproduction DBC must be rejected with filename, line 3, message 'M', signal 'V'.
    {
        const std::string n03_dbc =
            "BO_ 256 M: 8 ECU\n"
            " SG_ V : 0|32@1+ (1,0) [0|0] \"kPa\" ECU\n"
            "SIG_VALTYPE_ 256 V :\n"
            " 1;\n";
        const auto r = parse_dbc_to_document(n03_dbc, "repro_n03.dbc");
        CHECK(!r.ok());
        CHECK(r.error.find("repro_n03.dbc:3:") != std::string::npos);
        CHECK(r.error.find("message 'M'") != std::string::npos);
        CHECK(r.error.find("signal 'V'") != std::string::npos);
        CHECK(r.error.find("SIG_VALTYPE_ 1") != std::string::npos);
        CHECK_EQ(r.diagnostics.size(), std::size_t{1});
        CHECK_EQ(r.diagnostics[0].line, std::size_t{3});
    }

    // Multiline splits at every token boundary with LF, CRLF, CR, and blank lines.
    {
        const std::string cr_dbc =
            "BO_ 256 M: 8 ECU\r"
            " SG_ V : 0|32@1+ (1,0) [0|0] \"\" ECU\r"
            "SIG_VALTYPE_\r\r 256\r V\r :\r 2\r ;\r";
        const auto r = parse_dbc_to_document(cr_dbc, "cr_double.dbc");
        CHECK(!r.ok());
        CHECK(r.error.find("cr_double.dbc:3:") != std::string::npos);
        CHECK(r.error.find("SIG_VALTYPE_ 2") != std::string::npos);
        CHECK_EQ(r.diagnostics[0].line, std::size_t{3});
    }

    // Same-line non-semicolon preceding declarations (VERSION, BS_:, BU_:, SG_, CM_ missing ';', VAL_ missing ';').
    const std::vector<std::pair<std::string, std::size_t>> sameline_rejects = {
        {"VERSION \"\" SIG_VALTYPE_ 256 V : 1;\nBO_ 256 M: 8 ECU\n SG_ V : 0|32@1+ (1,0) [0|0] \"\" ECU\n", 1},
        {"BS_: SIG_VALTYPE_ 256 V : 1;\nBO_ 256 M: 8 ECU\n SG_ V : 0|32@1+ (1,0) [0|0] \"\" ECU\n", 1},
        {"BU_: ECU SIG_VALTYPE_ 256 V : 1;\nBO_ 256 M: 8 ECU\n SG_ V : 0|32@1+ (1,0) [0|0] \"\" ECU\n", 1},
        {"BO_ 256 M: 8 ECU\n SG_ V : 0|32@1+ (1,0) [0|0] \"kPa\" ECU SIG_VALTYPE_ 256 V : 1;\n", 2},
        {"BO_ 256 M: 8 ECU\n SG_ V : 0|32@1+ (1,0) [0|0] \"\" ECU\nCM_ BO_ 256 \"hi\" SIG_VALTYPE_ 256 V : 1;\n", 3},
        {"BO_ 256 M: 8 ECU\n SG_ V : 0|32@1+ (1,0) [0|0] \"\" ECU\nVAL_ 256 V 0 \"z\" SIG_VALTYPE_ 256 V : 1;\n", 3},
        {"BO_ 256 M: 8 ECU\n SG_ V : 0|32@1+ (1,0) [0|0] \"\" ECU\nBA_ \"ProtocolType\" \"CAN\" SIG_VALTYPE_ 256 V : 1;\n", 3},
    };
    for (const auto& [dbc, expected_line] : sameline_rejects)
    {
        const auto r = parse_dbc_to_document(dbc, "sameline.dbc");
        CHECK(!r.ok());
        CHECK(r.error.find("sameline.dbc:" + std::to_string(expected_line) + ":") != std::string::npos);
        CHECK(r.error.find("SIG_VALTYPE_ 1") != std::string::npos);
        CHECK_EQ(r.diagnostics.size(), std::size_t{1});
        CHECK_EQ(r.diagnostics[0].line, expected_line);
    }

    // Malformed / truncated / missing-colon / missing-semicolon forms are explicitly rejected with line numbers.
    const std::vector<std::string> malformed_decls = {
        "SIG_VALTYPE_",
        "SIG_VALTYPE_;",
        "SIG_VALTYPE_: 1;",
        "SIG_VALTYPE_ 256",
        "SIG_VALTYPE_ 256 V",
        "SIG_VALTYPE_ 256 V :",
        "SIG_VALTYPE_ 256 V : ;",
        "SIG_VALTYPE_ 256 V 0;",
        "SIG_VALTYPE_ 256 V : 0",
        "SIG_VALTYPE_ 256 V : 1",
        "SIG_VALTYPE_ 256 V : -1;",
        "SIG_VALTYPE_ 256 V : float;",
        "SIG_VALTYPE_ 256 V : 0.0;",
        "SIG_VALTYPE_ 256 V : 0 extra;",
        "SIG_VALTYPE_ 256V : 0;",
        "SIG_VALTYPE_ 256 V : 99999999999999999999999999;",
    };
    for (const auto& decl : malformed_decls)
    {
        const std::string dbc =
            "BO_ 256 M: 8 ECU\n"
            " SG_ V : 0|32@1+ (1,0) [0|0] \"\" ECU\n" +
            decl + "\n";
        const auto r = parse_dbc_to_document(dbc, "bad_vt.dbc");
        CHECK(!r.ok());
        CHECK(r.error.find("bad_vt.dbc:3:") != std::string::npos);
        CHECK(r.error.find("SIG_VALTYPE_") != std::string::npos);
        CHECK_EQ(r.diagnostics.size(), std::size_t{1});
        CHECK_EQ(r.diagnostics[0].line, std::size_t{3});
    }

    // Same-line valid type 0 after SG_ and valid type 0 multiline before another message.
    {
        const std::string ok_dbc =
            "BO_ 256 M: 8 ECU\n"
            " SG_ V : 0|32@1+ (1,0) [0|0] \"kPa\" ECU SIG_VALTYPE_ 256 V :\n"
            " 0; BO_ 257 M2: 8 ECU\n"
            " SG_ W : 0|8@1+ (1,0) [0|0] \"\" ECU\n";
        const auto r = parse_dbc_to_document(ok_dbc, "ok_sameline.dbc");
        CHECK(r.ok());
        CHECK_EQ(r.document->messages.size(), std::size_t{2});
    }

    // Tight delimiters, independent-msg SG_, multiline CM_ exact line offset, >64-bit BA_,
    // double UTF-8 BOM, CP1252 non-ASCII chars, and unterminated quotes at EOF.
    {
        const std::string cm_ml_missing_semi =
            "BO_ 256 M: 8 ECU\n"
            " SG_ V : 0|32@1+ (1,0) [0|0] \"kPa\" ECU\n"
            "CM_ BO_ 256 \"line1\n"
            "line2\" SIG_VALTYPE_ 256 V : 1;\n";
        const auto r = parse_dbc_to_document(cm_ml_missing_semi, "cm_ml.dbc");
        CHECK(!r.ok());
        CHECK(r.error.find("cm_ml.dbc:4:") != std::string::npos);
        CHECK(r.error.find("SIG_VALTYPE_ 1") != std::string::npos);
        CHECK_EQ(r.diagnostics[0].line, std::size_t{4});
    }
    {
        const std::string double_bom =
            "\xEF\xBB\xBF\xEF\xBB\xBFSIG_VALTYPE_ 256 V : 1;\n"
            "BO_ 256 M: 8 ECU\n"
            " SG_ V : 0|32@1+ (1,0) [0|0] \"kPa\" ECU\n";
        const auto r = parse_dbc_to_document(double_bom, "double_bom.dbc");
        CHECK(!r.ok());
        CHECK(r.error.find("double_bom.dbc:1:") != std::string::npos);
        CHECK(r.error.find("SIG_VALTYPE_ 1") != std::string::npos);
    }
    {
        const std::string cp1252_bs =
            "BS_: \xB2 SIG_VALTYPE_ 256 V : 1;\n"
            "BO_ 256 M: 8 ECU\n"
            " SG_ V : 0|32@1+ (1,0) [0|0] \"kPa\" ECU\n";
        const auto r = parse_dbc_to_document(cp1252_bs, "cp1252_bs.dbc");
        CHECK(!r.ok());
        CHECK(r.error.find("SIG_VALTYPE_ 1") != std::string::npos);
    }
    {
        const std::string unclosed =
            "BO_ 256 M: 8 ECU\n"
            " SG_ V : 0|32@1+ (1,0) [0|0] \"kPa\" ECU\n"
            "CM_ \"unclosed quote\n"
            "SIG_VALTYPE_ 256 V : 1;\n";
        const auto r = parse_dbc_to_document(unclosed, "unclosed.dbc");
        CHECK(!r.ok());
        CHECK(r.error.find("unclosed.dbc:3:") != std::string::npos);
        CHECK(r.error.find("unterminated quoted string") != std::string::npos);
        CHECK_EQ(r.diagnostics[0].line, std::size_t{3});
    }
    {
        const std::string indep_named_svt =
            "BO_ 3221225472 VECTOR__INDEPENDENT_SIG_MSG: 0 Vector__XXX\n"
            " SG_ SIG_VALTYPE_ : 0|8@1+ (1,0) [0|0] \"\" Vector__XXX\n"
            "BO_ 256 M: 8 ECU\n"
            " SG_ V : 0|8@1+ (1,0) [0|0] \"\" ECU\n";
        CHECK(parse_dbc_to_document(indep_named_svt, "indep_svt_name.dbc").ok());
    }
}

TEST_CASE(dbc_failed_parse_and_registration_preserve_registry_revision_and_allow_reload)
{
    const std::string valid_initial =
        "BO_ 512 InitialMsg: 8 ECU\n"
        " SG_ Count : 0|16@1+ (1,0) [0|0] \"\" ECU\n";
    const std::string n03_bad_dbc =
        "BO_ 256 M: 8 ECU\n"
        " SG_ V : 0|32@1+ (1,0) [0|0] \"kPa\" ECU\n"
        "SIG_VALTYPE_ 256 V :\n"
        " 1;\n";
    const std::string valid_reloaded =
        "BO_ 256 M: 8 ECU\n"
        " SG_ V : 0|32@1+ (1,0) [0|0] \"kPa\" ECU\n"
        "SIG_VALTYPE_ 256 V :\n"
        " 0;\n";

    CodecRegistry reg;
    CHECK_EQ(reg.revision(), std::uint64_t{0});

    auto p1 = parse_dbc_to_document(valid_initial, "initial.dbc");
    CHECK(p1.ok());
    const auto r1 = reg.register_document("CAN1", "src-init", "initial.dbc", std::move(*p1.document));
    CHECK(r1.ok);
    CHECK_EQ(r1.codec_revision, std::uint64_t{1});
    CHECK_EQ(reg.revision(), std::uint64_t{1});

    // Failing DBC parse (N03 multiline float) cannot register, and a failing register_document
    // preserves revision == 1 and existing registrations.
    const auto p_bad = parse_dbc_to_document(n03_bad_dbc, "repro_n03.dbc");
    CHECK(!p_bad.ok());

    DefinitionDocument invalid_doc{};
    invalid_doc.source_name = "broken.dbc";
    invalid_doc.messages.push_back(MessageDef{
        .name = "BadStd",
        .kind = MatchKind::Raw,
        .can_id = 0x800u,
        .extended = false,
        .length = 8,
    });
    const auto r_fail = reg.register_document("CAN1", "src-bad", "broken.dbc", std::move(invalid_doc));
    CHECK(!r_fail.ok);
    CHECK_EQ(r_fail.codec_revision, std::uint64_t{1});
    CHECK_EQ(reg.revision(), std::uint64_t{1});
    CHECK_EQ(reg.list_sources("CAN1").size(), std::size_t{1});
    CHECK(reg.list_sources("CAN1")[0].id == "src-init");

    // Existing registration still decodes cleanly after failed registration.
    const std::array<std::uint8_t, 8> init_bytes{0x2A, 0x00, 0, 0, 0, 0, 0, 0};
    const auto dec1 = reg.decode_raw(RawFrameInput{.network = "CAN1", .can_id = 512, .extended = false, .data = init_bytes});
    CHECK(dec1.status == DecodeStatus::Decoded);
    CHECK_EQ(dec1.codec_revision, std::uint64_t{1});
    CHECK_EQ(*dec1.signals[0].physical, 42.0);

    // Subsequent re-load / re-registration with valid DBC succeeds and increments revision to 2.
    auto p2 = parse_dbc_to_document(valid_reloaded, "fixed_n03.dbc");
    CHECK(p2.ok());
    const auto r2 = reg.register_document("CAN1", "src-fixed", "fixed_n03.dbc", std::move(*p2.document));
    CHECK(r2.ok);
    CHECK_EQ(r2.codec_revision, std::uint64_t{2});
    CHECK_EQ(reg.revision(), std::uint64_t{2});
    CHECK_EQ(reg.list_sources("CAN1").size(), std::size_t{2});

    const std::array<std::uint8_t, 8> m_bytes{0x64, 0x00, 0, 0, 0, 0, 0, 0};
    const auto dec2 = reg.decode_raw(RawFrameInput{.network = "CAN1", .can_id = 256, .extended = false, .data = m_bytes});
    CHECK(dec2.status == DecodeStatus::Decoded);
    CHECK_EQ(dec2.codec_revision, std::uint64_t{2});
    CHECK_EQ(*dec2.signals[0].physical, 100.0);
}
