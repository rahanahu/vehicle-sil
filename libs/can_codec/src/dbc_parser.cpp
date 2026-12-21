// SPDX-License-Identifier: MIT
//
// Pure C++20 Vector DBC -> canonical CAN Codec DefinitionDocument parser.
// Matches python/vehicle_sil_control/dbc_convert.py semantics verbatim (including exact decimal
// rational raw_min/raw_max computation via arbitrary-precision integer arithmetic).
#include "vehicle_sil/can_codec/dbc_parser.hpp"
#include "dbc_decimal.hpp"
#include "dbc_lexer.hpp"
#include "internal.hpp"

#include <algorithm>
#include <cstddef>
#include <cstdint>
#include <limits>
#include <optional>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <variant>
#include <vector>

namespace vehicle_sil::can_codec {

std::string_view to_string(DbcMode mode) noexcept
{
    switch (mode)
    {
    case DbcMode::Auto:
        return "auto";
    case DbcMode::Raw:
        return "raw";
    case DbcMode::J1939:
        return "j1939";
    }
    return "unknown";
}

namespace {

using detail::BigInt;
using detail::Cursor;
using detail::Decimal;
using detail::check_end_semicolon;
using detail::exact_div_sub_bounds;
using detail::is_digit;
using detail::is_ident_char;
using detail::iter_dbc_statements;
using detail::normalize_encoding_and_bom;
using detail::parse_decimal;
using detail::parse_i64_decimal;
using detail::parse_u64_decimal;
using detail::strip_trailing_semicolon;
using detail::to_lower_ascii;
using detail::trim_ascii;
using detail::unescape_dbc_string;

constexpr std::uint32_t kMaxStandardId = 0x7FFu;
constexpr std::uint32_t kMaxExtendedId = 0x1FFFFFFFu;
constexpr std::uint64_t kExtendedFlag = 0x80000000ULL;
constexpr std::uint64_t kIndependentSigMsgId = 0xC0000000ULL;
constexpr std::uint32_t kMaxRawLength = 64u;
constexpr std::uint32_t kMaxJ1939Length = static_cast<std::uint32_t>(j1939::kMaxTransportLength);

ParseDocumentResult dbc_error(std::string_view filename, std::size_t line_no, std::string_view detail_msg)
{
    std::string msg = std::string(filename) + ":" + std::to_string(line_no) + ": " + std::string(detail_msg);
    return ParseDocumentResult{std::nullopt, msg, {ParseDiagnostic{msg, line_no}}};
}

bool is_ns_symbol_line(std::string_view stmt) noexcept
{
    Cursor c{stmt, 0};
    c.skip_ws();
    if (c.eof())
    {
        return false;
    }
    std::string_view tok;
    while (!c.eof())
    {
        if (!c.read_ident(tok))
        {
            return false;
        }
        if (!c.eof() && c.skip_ws() == 0)
        {
            return false;
        }
    }
    return true;
}

bool is_ns_section_header(std::string_view stmt) noexcept
{
    Cursor c{stmt, 0};
    c.skip_ws();
    if (!c.consume_keyword("NS_"))
    {
        return false;
    }
    c.skip_ws();
    if (!c.consume_char(':'))
    {
        return false;
    }
    c.skip_ws();
    return c.eof() || is_ns_symbol_line(c.rest());
}

enum class TrailingScanMode
{
    Strict,    // VERSION, BS_:, non-header NS_: cannot hold a bare `SIG_VALTYPE_` identifier.
    IdentList, // BU_:, SG_ receivers: may hold bare `SIG_VALTYPE_` node/receiver; never `;`-terminated.
    AttrSemi,  // BA_, BA_REL_, BA_SGTYPE_, CAT_: `;`-terminated; allows `<num_token>;` scalar value on `SIG_VALTYPE_`.
    OtherSemi, // VAL_, CM_, BO_TX_BU_, SIG_GROUP_, etc.: `;`-terminated; allows bare `SIG_VALTYPE_` before `;`/`,`.
};

struct TrailingSigValtype
{
    std::size_t pos = 0;         // Offset immediately after `SIG_VALTYPE_` in `statements[idx].text`.
    std::size_t line_offset = 0; // Number of `\n` characters before `SIG_VALTYPE_` in `statements[idx].text`.
};

bool is_val_items_start(std::string_view stmt, std::size_t pos) noexcept
{
    Cursor c{stmt, pos};
    c.skip_ws();
    if (!c.eof() && c.peek() == ';')
    {
        return true;
    }
    std::string_view int_tok;
    if (c.read_int_token(int_tok))
    {
        c.skip_ws();
        if (!c.eof() && c.peek() == '"')
        {
            return true;
        }
    }
    return false;
}

// Skip the leading object-name slot for DBC declarations whose object/signal/table name may
// literally be `SIG_VALTYPE_`, while preserving detection of any trailing `SIG_VALTYPE_`
// declaration glued after the slot.
std::size_t fallback_scan_from(std::string_view stmt, std::string_view keyword, std::size_t kw_end,
                               bool kw_word_boundary) noexcept
{
    if (!kw_word_boundary)
    {
        return 0;
    }
    Cursor c{stmt, kw_end};
    if (keyword == "EV_" || keyword == "EV_DATA_" || keyword == "ENVVAR_DATA_" || keyword == "SIGTYPE_VALTYPE_")
    {
        std::string_view name;
        if ((c.skip_ws() > 0) && c.read_ident(name))
        {
            const std::size_t after_name = c.pos;
            c.skip_ws();
            if (!c.eof() && c.peek() == ':')
            {
                return after_name;
            }
        }
        return 0;
    }
    if (keyword == "SGTYPE_")
    {
        std::string_view tok;
        if (c.skip_ws() == 0)
        {
            return 0;
        }
        if (c.read_uint_token(tok))
        {
            if ((c.skip_ws() == 0) || !c.read_ident(tok))
            {
                return 0;
            }
        }
        else if (!c.read_ident(tok))
        {
            return 0;
        }
        const std::size_t after_name = c.pos;
        c.skip_ws();
        if (!c.eof() && c.peek() == ':')
        {
            return after_name;
        }
        return 0;
    }
    if (keyword == "SIG_TYPE_REF_")
    {
        std::string_view raw_id_tok, sig_name;
        if ((c.skip_ws() > 0) && c.read_uint_token(raw_id_tok) && (c.skip_ws() > 0) && c.read_ident(sig_name))
        {
            const std::size_t after_name = c.pos;
            c.skip_ws();
            if (!c.eof() && c.peek() == ':')
            {
                return after_name;
            }
        }
        return 0;
    }
    if (keyword == "SIG_GROUP_")
    {
        std::string_view raw_id_tok, grp_name, reps_tok;
        if ((c.skip_ws() > 0) && c.read_uint_token(raw_id_tok) && (c.skip_ws() > 0) && c.read_ident(grp_name))
        {
            const std::size_t after_name = c.pos;
            if ((c.skip_ws() > 0) && c.read_uint_token(reps_tok))
            {
                c.skip_ws();
                if (!c.eof() && c.peek() == ':')
                {
                    return after_name;
                }
            }
        }
        return 0;
    }
    if (keyword == "VAL_TABLE_" || keyword == "SGTYPE_VAL_" || keyword == "VAL_")
    {
        std::string_view name;
        if ((c.skip_ws() > 0) && c.read_ident(name) && is_val_items_start(stmt, c.pos))
        {
            return c.pos;
        }
        return 0;
    }
    if (keyword == "CAT_DEF_")
    {
        std::string_view cat_name, num_tok;
        if ((c.skip_ws() > 0) && c.read_ident(cat_name))
        {
            const std::size_t after_name = c.pos;
            if ((c.skip_ws() > 0) && c.read_uint_token(num_tok))
            {
                if (c.skip_ws() > 0)
                {
                    (void)c.read_uint_token(num_tok);
                    c.skip_ws();
                }
                if (!c.eof() && c.peek() == ';')
                {
                    return after_name;
                }
            }
        }
        return 0;
    }
    if (keyword == "BA_REL_")
    {
        std::string_view attr_raw, rel_type, node_name, id_tok, val_tok;
        if ((c.skip_ws() > 0) && c.read_quoted(attr_raw) && (c.skip_ws() > 0) && c.read_ident(rel_type) &&
            rel_type == "BU_BO_REL_" && (c.skip_ws() > 0) && c.read_ident(node_name))
        {
            const std::size_t after_node = c.pos;
            if (c.skip_ws() > 0)
            {
                const std::size_t before_id = c.pos;
                std::string_view maybe_bo;
                if (c.read_ident(maybe_bo) && (maybe_bo != "BO_" || c.skip_ws() == 0))
                {
                    c.pos = before_id;
                }
                if (c.read_uint_token(id_tok) && (c.skip_ws() > 0) && !c.eof() &&
                    (c.peek() == '"' || c.read_num_token(val_tok)))
                {
                    return after_node;
                }
            }
        }
        return 0;
    }
    return 0;
}

// Quote-aware O(len(stmt)) scan for a trailing `SIG_VALTYPE_` declaration glued onto another statement.
// Preserves bare objects literally named `SIG_VALTYPE_` (signals/nodes in `BU_:`, `BO_TX_BU_`,
// `SIG_GROUP_`, `CM_`, `BA_`/`BA_REL_`, and `SG_` receivers) while catching real and malformed
// same-line and EOL-split `SIG_VALTYPE_` declarations.
std::optional<TrailingSigValtype> find_trailing_sig_valtype(const std::vector<detail::Statement>& statements,
                                                            std::size_t idx, std::size_t scan_from,
                                                            TrailingScanMode mode) noexcept
{
    const std::string_view stmt = statements[idx].text;
    std::size_t line_offset = 0;
    for (std::size_t i = 0; i < scan_from && i < stmt.size(); ++i)
    {
        if (stmt[i] == '\n')
        {
            ++line_offset;
        }
    }

    std::size_t pos = scan_from;
    while (pos < stmt.size())
    {
        const char ch = stmt[pos];
        if (ch == '"')
        {
            ++pos;
            while (pos < stmt.size())
            {
                const char q = stmt[pos];
                if (q == '\\' && pos + 1 < stmt.size())
                {
                    if (stmt[pos + 1] == '\n')
                    {
                        ++line_offset;
                    }
                    pos += 2;
                    continue;
                }
                if (q == '\n')
                {
                    ++line_offset;
                }
                ++pos;
                if (q == '"')
                {
                    break;
                }
            }
            continue;
        }
        if (ch == '\n')
        {
            ++line_offset;
            ++pos;
            continue;
        }
        if (detail::is_ident_start(ch))
        {
            const std::size_t start = pos++;
            while (pos < stmt.size() && is_ident_char(stmt[pos]))
            {
                ++pos;
            }
            if (stmt.substr(start, pos - start) != "SIG_VALTYPE_")
            {
                continue;
            }
            if (mode == TrailingScanMode::Strict)
            {
                return TrailingSigValtype{pos, line_offset};
            }
            std::size_t p = pos;
            while (p < stmt.size() && detail::is_ascii_space(stmt[p]))
            {
                ++p;
            }
            bool is_decl = false;
            if (p < stmt.size())
            {
                const char next = stmt[p];
                if (is_digit(next) || next == '+' || next == '-' || next == '.')
                {
                    if (mode == TrailingScanMode::AttrSemi)
                    {
                        Cursor num_c{stmt, p};
                        std::string_view num_tok;
                        if (num_c.read_num_token(num_tok))
                        {
                            num_c.skip_ws();
                            // Distinguish `BA_ "Attr" SG_ 256 SIG_VALTYPE_ 12.5;` (scalar attribute + `;`)
                            // from `BA_ "X" 100 SIG_VALTYPE_ 256 V : 1;` or `-256 V : 1;`.
                            is_decl = (num_c.eof() || num_c.peek() != ';');
                        }
                        else
                        {
                            is_decl = true;
                        }
                    }
                    else
                    {
                        is_decl = true;
                    }
                }
                else if (next == ':')
                {
                    is_decl = true;
                }
                else if (next == ';' && mode == TrailingScanMode::IdentList)
                {
                    is_decl = true;
                }
                else if (detail::is_ident_start(next))
                {
                    // Catch malformed non-digit message IDs like `SIG_VALTYPE_ bad V : 1;`
                    // while preserving plain identifier lists (`BU_: SIG_VALTYPE_ ECU2`,
                    // `SIG_GROUP_ 256 G 1 : SIG_VALTYPE_ V;`, `BA_REL_ ... SIG_VALTYPE_ SG_ 256 ...`).
                    Cursor look{stmt, p};
                    std::string_view tok;
                    (void)look.read_ident(tok);
                    look.skip_ws();
                    if (!look.eof() && detail::is_ident_start(look.peek()))
                    {
                        (void)look.read_ident(tok);
                        look.skip_ws();
                    }
                    const auto is_decl_punct = [&](char c) noexcept {
                        return c == ':' || (c == ';' && mode == TrailingScanMode::IdentList);
                    };
                    if (!look.eof())
                    {
                        is_decl = is_decl_punct(look.peek());
                    }
                    else if (idx + 1 < statements.size() && !statements[idx + 1].text.empty())
                    {
                        is_decl = is_decl_punct(statements[idx + 1].text[0]);
                    }
                }
            }
            else if (idx + 1 < statements.size())
            {
                const std::string_view next_stmt = statements[idx + 1].text;
                if (!next_stmt.empty())
                {
                    const char n0 = next_stmt[0];
                    if (is_digit(n0) || n0 == '+' || n0 == '-' || n0 == '.' || n0 == ':' || n0 == ';')
                    {
                        is_decl = true;
                    }
                }
            }
            if (is_decl)
            {
                return TrailingSigValtype{pos, line_offset};
            }
            continue;
        }
        ++pos;
    }
    return std::nullopt;
}

ParseDocumentResult msg_error(std::string_view filename, std::size_t line_no, std::string_view msg_name,
                              std::string_view detail_msg)
{
    return dbc_error(filename, line_no, "message '" + std::string(msg_name) + "': " + std::string(detail_msg));
}

ParseDocumentResult sig_error(std::string_view filename, std::size_t line_no, std::string_view msg_name,
                              std::string_view sig_name, std::string_view detail_msg)
{
    return dbc_error(filename, line_no,
                     "message '" + std::string(msg_name) + "' signal '" + std::string(sig_name) +
                         "': " + std::string(detail_msg));
}

struct DbcSignal
{
    std::string name{};
    std::size_t line = 1;
    std::uint32_t start_bit = 0;
    std::uint8_t length = 1;
    j1939::codec::ByteOrder byte_order = j1939::codec::ByteOrder::LittleEndian;
    bool is_signed = false;
    Decimal scale{};
    Decimal offset{};
    Decimal phys_min{};
    Decimal phys_max{};
    std::string unit{};
    std::string comment{};
    std::optional<std::uint32_t> spn{};
    // Raw value (two's complement sign-extended to 64 bits if signed) -> label.
    std::unordered_map<std::uint64_t, std::string> val_entries{};
};

struct DbcMessage
{
    std::uint64_t raw_id = 0;
    std::uint32_t can_id = 0;
    bool extended = false;
    std::string name{};
    std::uint64_t length = 0;
    std::size_t line = 1;
    std::string comment{};
    std::optional<std::variant<std::int64_t, std::string>> vframe_format{};
    std::vector<DbcSignal> signals{};
};

struct PendingVal
{
    std::size_t line = 1;
    std::uint64_t raw_id = 0;
    std::string sig_name{};
    std::string items_body{};
};
struct PendingCmBo { std::uint64_t raw_id = 0; std::string comment{}; };
struct PendingCmSg { std::uint64_t raw_id = 0; std::string sig_name{}; std::string comment{}; };
struct PendingVFrame { std::uint64_t raw_id = 0; std::variant<std::int64_t, std::string> value{}; };
struct PendingSpn { std::size_t line = 1; std::uint64_t raw_id = 0; std::string sig_name{}; std::string raw_text{}; };
struct PendingValType { std::size_t line = 1; std::uint64_t raw_id = 0; std::string sig_name{}; std::uint64_t val_type = 0; };
struct PendingMulVal { std::size_t line = 1; std::uint64_t raw_id = 0; std::string sig_name{}; };

struct J1939DecodedId
{
    std::uint32_t pgn = 0;
    std::uint8_t sa = 0;
    std::optional<std::uint8_t> da{};
    bool pdu1 = false;
};

J1939DecodedId decode_j1939_29bit(std::uint32_t can_id) noexcept
{
    const std::uint32_t edp = (can_id >> 25) & 0x1u;
    const std::uint32_t dp = (can_id >> 24) & 0x1u;
    const std::uint32_t pf = (can_id >> 16) & 0xFFu;
    const std::uint32_t ps = (can_id >> 8) & 0xFFu;
    const std::uint8_t sa = static_cast<std::uint8_t>(can_id & 0xFFu);
    const bool pdu1 = pf < 240u;
    const std::uint32_t pgn = (edp << 17) | (dp << 16) | (pf << 8) | (pdu1 ? 0u : ps);
    return J1939DecodedId{
        .pgn = pgn,
        .sa = sa,
        .da = pdu1 ? std::optional<std::uint8_t>{static_cast<std::uint8_t>(ps)} : std::nullopt,
        .pdu1 = pdu1,
    };
}

bool is_j1939_message(const DbcMessage& msg, const std::optional<std::string>& protocol_type, DbcMode mode)
{
    if (mode == DbcMode::Raw)
    {
        return false;
    }
    if (mode == DbcMode::J1939)
    {
        return true;
    }
    if (!msg.extended)
    {
        return false;
    }
    if (msg.vframe_format)
    {
        if (const auto* iv = std::get_if<std::int64_t>(&*msg.vframe_format))
        {
            return *iv == 3;
        }
        const auto& sv = std::get<std::string>(*msg.vframe_format);
        const std::string lower = to_lower_ascii(trim_ascii(sv));
        return lower == "j1939pg" || lower == "j1939";
    }
    return protocol_type.has_value() && to_lower_ascii(trim_ascii(*protocol_type)) == "j1939";
}

struct ParsedDbcState
{
    std::vector<DbcMessage> messages{};
    std::unordered_map<std::uint64_t, std::size_t> by_raw_id{};
    std::unordered_set<std::string> seen_names{};
    std::optional<std::string> protocol_type_default{};
    std::optional<std::string> protocol_type_explicit{};
    std::vector<PendingVal> pending_val{};
    std::vector<PendingCmBo> pending_cm_bo{};
    std::vector<PendingCmSg> pending_cm_sg{};
    std::vector<PendingVFrame> pending_vframe{};
    std::vector<PendingSpn> pending_spn{};
    std::vector<PendingValType> pending_valtype{};
    std::vector<PendingMulVal> pending_mul_val{};
};

std::optional<ParseDocumentResult> parse_bo_statement(Cursor& c, std::string_view filename, std::size_t line_no,
                                                      ParsedDbcState& st, std::optional<std::size_t>& current_msg_idx,
                                                      bool& skipping_independent)
{
    std::string_view raw_id_tok;
    std::string_view msg_name;
    std::string_view dlc_tok;
    std::string_view tx_node;
    std::uint64_t raw_id = 0;
    std::uint64_t dlc = 0;
    const bool ok_syntax = (c.skip_ws() > 0) && c.read_uint_token(raw_id_tok) && (c.skip_ws() > 0) &&
                           c.read_ident(msg_name) && (c.skip_ws(), c.consume_char(':')) &&
                           (c.skip_ws(), c.read_uint_token(dlc_tok)) && (c.skip_ws() > 0) &&
                           c.read_non_ws(tx_node) && (c.skip_ws(), c.eof());
    if (!ok_syntax || !parse_u64_decimal(dlc_tok, dlc))
    {
        return dbc_error(filename, line_no, "malformed BO_ message definition");
    }
    if (!parse_u64_decimal(raw_id_tok, raw_id))
    {
        return msg_error(filename, line_no, msg_name,
                         "CAN ID " + std::string(raw_id_tok) + " has reserved/out-of-range bits set");
    }
    if (raw_id == kIndependentSigMsgId || msg_name == "VECTOR__INDEPENDENT_SIG_MSG")
    {
        current_msg_idx.reset();
        skipping_independent = true;
        return std::nullopt;
    }
    skipping_independent = false;
    if ((raw_id & ~(kExtendedFlag | std::uint64_t{kMaxExtendedId})) != 0ULL)
    {
        return msg_error(filename, line_no, msg_name,
                         "CAN ID " + std::to_string(raw_id) + " (" + detail::format_hex(raw_id) +
                             ") has reserved/out-of-range bits set");
    }
    const bool extended = (raw_id & kExtendedFlag) != 0ULL;
    const auto can_id = static_cast<std::uint32_t>(raw_id & kMaxExtendedId);
    if (!extended && can_id > kMaxStandardId)
    {
        return msg_error(filename, line_no, msg_name,
                         "standard CAN ID " + detail::format_hex(can_id) + " exceeds 0x7FF");
    }
    if (!st.seen_names.emplace(msg_name).second)
    {
        return dbc_error(filename, line_no, "duplicate message name '" + std::string(msg_name) + "'");
    }
    if (const auto dup_it = st.by_raw_id.find(raw_id); dup_it != st.by_raw_id.end())
    {
        const auto& prev = st.messages[dup_it->second];
        return msg_error(filename, line_no, msg_name,
                         "duplicate CAN ID " + std::to_string(raw_id) + " (" + detail::format_hex(can_id) +
                             "), already defined by message '" + prev.name + "' at line " +
                             std::to_string(prev.line));
    }
    const std::size_t idx = st.messages.size();
    st.messages.push_back(DbcMessage{
        .raw_id = raw_id,
        .can_id = can_id,
        .extended = extended,
        .name = std::string(msg_name),
        .length = dlc,
        .line = line_no,
    });
    st.by_raw_id.emplace(raw_id, idx);
    current_msg_idx = idx;
    return std::nullopt;
}

std::optional<ParseDocumentResult> parse_sg_statement(Cursor& c, std::string_view filename, std::size_t line_no,
                                                      DbcMessage& cur_msg)
{
    std::string_view sig_name, mux_tok, start_tok, len_tok;
    std::string_view scale_tok, offset_tok, min_tok, max_tok, unit_raw;
    auto malformed = [&]() { return msg_error(filename, line_no, cur_msg.name, "malformed SG_ signal definition"); };

    if (c.skip_ws() == 0 || !c.read_ident(sig_name))
    {
        return malformed();
    }
    const std::size_t ws_after_name = c.skip_ws();
    if (!c.eof() && c.peek() != ':')
    {
        if (ws_after_name == 0 || (c.peek() != 'm' && c.peek() != 'M'))
        {
            return malformed();
        }
        const std::size_t mux_start = c.pos++;
        while (!c.eof() && is_digit(c.peek()))
        {
            ++c.pos;
        }
        if (!c.eof() && (c.peek() == 'm' || c.peek() == 'M'))
        {
            ++c.pos;
        }
        mux_tok = c.s.substr(mux_start, c.pos - mux_start);
        c.skip_ws();
    }
    if (!c.consume_char(':') || (c.skip_ws(), !c.read_uint_token(start_tok)) || (c.skip_ws(), !c.consume_char('|')) ||
        (c.skip_ws(), !c.read_uint_token(len_tok)) || (c.skip_ws(), !c.consume_char('@')))
    {
        return malformed();
    }
    c.skip_ws();
    if (c.eof() || (c.peek() != '0' && c.peek() != '1'))
    {
        return malformed();
    }
    const char order_ch = c.s[c.pos++];
    c.skip_ws();
    if (c.eof() || (c.peek() != '+' && c.peek() != '-'))
    {
        return malformed();
    }
    const char sign_ch = c.s[c.pos++];
    if ((c.skip_ws(), !c.consume_char('(')) || (c.skip_ws(), !c.read_num_token(scale_tok)) ||
        (c.skip_ws(), !c.consume_char(',')) || (c.skip_ws(), !c.read_num_token(offset_tok)) ||
        (c.skip_ws(), !c.consume_char(')')) || (c.skip_ws(), !c.consume_char('[')) ||
        (c.skip_ws(), !c.read_num_token(min_tok)) || (c.skip_ws(), !c.consume_char('|')) ||
        (c.skip_ws(), !c.read_num_token(max_tok)) || (c.skip_ws(), !c.consume_char(']')) ||
        (c.skip_ws(), !c.read_quoted(unit_raw)))
    {
        return malformed();
    }
    if (!mux_tok.empty())
    {
        return sig_error(filename, line_no, cur_msg.name, sig_name,
                         "DBC multiplexing ('" + std::string(mux_tok) +
                             "') is not supported; split into separate messages with 'selector' in YAML");
    }

    std::uint64_t start_bit_u64 = 0;
    std::uint64_t len_u64 = 0;
    if (!parse_u64_decimal(len_tok, len_u64) || len_u64 < 1u || len_u64 > 64u)
    {
        return sig_error(filename, line_no, cur_msg.name, sig_name,
                         "signal length " + std::string(len_tok) + " must be between 1 and 64 bits");
    }
    if (!parse_u64_decimal(start_tok, start_bit_u64) ||
        start_bit_u64 > static_cast<std::uint64_t>((std::numeric_limits<std::uint32_t>::max)()))
    {
        return sig_error(filename, line_no, cur_msg.name, sig_name,
                         "does not fit in message length (" + std::to_string(cur_msg.length) + " bytes)");
    }

    Decimal scale{};
    Decimal offset{};
    Decimal phys_min{};
    Decimal phys_max{};
    std::string num_err;
    if (!parse_decimal(scale_tok, filename, line_no, "scale", cur_msg.name, sig_name, scale, num_err) ||
        !parse_decimal(offset_tok, filename, line_no, "offset", cur_msg.name, sig_name, offset, num_err))
    {
        return ParseDocumentResult{std::nullopt, std::move(num_err)};
    }
    if (scale.is_zero())
    {
        return sig_error(filename, line_no, cur_msg.name, sig_name, "scale must not be 0");
    }
    if (!parse_decimal(min_tok, filename, line_no, "min", cur_msg.name, sig_name, phys_min, num_err) ||
        !parse_decimal(max_tok, filename, line_no, "max", cur_msg.name, sig_name, phys_max, num_err))
    {
        return ParseDocumentResult{std::nullopt, std::move(num_err)};
    }

    cur_msg.signals.push_back(DbcSignal{
        .name = std::string(sig_name),
        .line = line_no,
        .start_bit = static_cast<std::uint32_t>(start_bit_u64),
        .length = static_cast<std::uint8_t>(len_u64),
        .byte_order = (order_ch == '1') ? j1939::codec::ByteOrder::LittleEndian
                                        : j1939::codec::ByteOrder::BigEndian,
        .is_signed = (sign_ch == '-'),
        .scale = std::move(scale),
        .offset = std::move(offset),
        .phys_min = std::move(phys_min),
        .phys_max = std::move(phys_max),
        .unit = unescape_dbc_string(unit_raw),
    });
    return std::nullopt;
}

std::optional<ParseDocumentResult> parse_sig_valtype_declaration(
    const std::vector<detail::Statement>& statements, std::size_t& idx, std::size_t start_pos,
    std::size_t start_line, std::string_view filename, ParsedDbcState& st)
{
    Cursor c{statements[idx].text, start_pos};

    auto skip_ws_across = [&]() -> std::size_t {
        std::size_t skipped = c.skip_ws();
        while (c.eof() && idx + 1 < statements.size())
        {
            ++idx;
            c = Cursor{statements[idx].text, 0};
            ++skipped;
            skipped += c.skip_ws();
        }
        return skipped;
    };

    if (skip_ws_across() == 0 || c.eof())
    {
        return dbc_error(filename, start_line, "malformed SIG_VALTYPE_ declaration: expected message ID");
    }
    std::uint64_t raw_id = 0;
    if (!c.read_u64(raw_id))
    {
        return dbc_error(filename, start_line, "malformed SIG_VALTYPE_ declaration: invalid message ID");
    }
    if (skip_ws_across() == 0 || c.eof())
    {
        return dbc_error(filename, start_line, "malformed SIG_VALTYPE_ declaration: expected signal name");
    }
    std::string_view sig_name;
    if (!c.read_ident(sig_name))
    {
        return dbc_error(filename, start_line, "malformed SIG_VALTYPE_ declaration: expected signal name");
    }
    skip_ws_across();
    if (c.eof() || !c.consume_char(':'))
    {
        return dbc_error(filename, start_line, "malformed SIG_VALTYPE_ declaration: expected ':'");
    }
    skip_ws_across();
    if (c.eof())
    {
        return dbc_error(filename, start_line, "malformed SIG_VALTYPE_ declaration: expected value type");
    }
    std::uint64_t val_type = 0;
    if (!c.read_u64(val_type))
    {
        return dbc_error(filename, start_line,
                         "malformed SIG_VALTYPE_ declaration: expected unsigned integer value type");
    }
    skip_ws_across();
    if (c.eof() || !c.consume_char(';'))
    {
        return dbc_error(filename, start_line, "malformed SIG_VALTYPE_ declaration: missing ';' terminator");
    }
    // `iter_dbc_statements` splits immediately after every `;` outside quotes, so no tokens remain.
    st.pending_valtype.push_back(PendingValType{start_line, raw_id, std::string(sig_name), val_type});
    return std::nullopt;
}

bool parse_ba_statement(Cursor& c, std::size_t line_no, ParsedDbcState& st)
{
    std::string_view attr_name;
    if ((c.skip_ws() == 0) || !c.read_quoted(attr_name) || (c.skip_ws() == 0) || c.eof())
    {
        return false;
    }
    if (c.peek() == '"')
    {
        std::string_view val_raw;
        if (c.read_quoted(val_raw) && check_end_semicolon(c))
        {
            if (attr_name == "ProtocolType")
            {
                st.protocol_type_explicit = unescape_dbc_string(val_raw);
            }
            return true;
        }
        return false;
    }
    std::string_view target;
    if (!c.read_non_ws(target))
    {
        return false;
    }
    if (target == "BO_")
    {
        std::uint64_t raw_id = 0;
        if ((c.skip_ws() > 0) && c.read_u64(raw_id) && (c.skip_ws() > 0) && !c.eof())
        {
            if (c.peek() == '"')
            {
                std::string_view val_raw;
                if (c.read_quoted(val_raw) && check_end_semicolon(c))
                {
                    if (attr_name == "VFrameFormat")
                    {
                        st.pending_vframe.push_back(PendingVFrame{raw_id, unescape_dbc_string(val_raw)});
                    }
                    return true;
                }
            }
            else
            {
                std::int64_t int_val = 0;
                if (c.read_i64(int_val) && check_end_semicolon(c))
                {
                    if (attr_name == "VFrameFormat")
                    {
                        st.pending_vframe.push_back(PendingVFrame{raw_id, int_val});
                    }
                    return true;
                }
            }
        }
        return false;
    }
    if (target == "SG_")
    {
        std::uint64_t raw_id = 0;
        std::string_view sig_name, spn_tok;
        if ((c.skip_ws() > 0) && c.read_u64(raw_id) && (c.skip_ws() > 0) && c.read_ident(sig_name) &&
            (c.skip_ws() > 0) && c.read_int_token(spn_tok) && check_end_semicolon(c))
        {
            if (attr_name == "SPN")
            {
                st.pending_spn.push_back(PendingSpn{line_no, raw_id, std::string(sig_name), std::string(spn_tok)});
            }
            return true;
        }
    }
    return false;
}

std::optional<ParseDocumentResult> apply_pending_metadata(std::string_view filename, ParsedDbcState& st)
{
    // Reject SG_MUL_VAL_ extended multiplexing declarations.
    for (const auto& mv : st.pending_mul_val)
    {
        if (mv.raw_id == kIndependentSigMsgId)
        {
            continue;
        }
        const auto it = st.by_raw_id.find(mv.raw_id);
        const std::string msg_name =
            (it != st.by_raw_id.end()) ? st.messages[it->second].name : detail::format_hex(mv.raw_id & kMaxExtendedId);
        return sig_error(filename, mv.line, msg_name, mv.sig_name,
                         "DBC extended multiplexing (SG_MUL_VAL_) is not supported; "
                         "split into separate messages with 'selector' in YAML");
    }

    // Reject IEEE-754 float/double signals explicitly.
    for (const auto& vt : st.pending_valtype)
    {
        if (vt.raw_id == kIndependentSigMsgId || vt.val_type == 0u)
        {
            continue;
        }
        const auto it = st.by_raw_id.find(vt.raw_id);
        const std::string msg_name =
            (it != st.by_raw_id.end()) ? st.messages[it->second].name : detail::format_hex(vt.raw_id & kMaxExtendedId);
        std::string kind_desc;
        if (vt.val_type == 1u)
        {
            kind_desc = "IEEE-754 32-bit float";
        }
        else if (vt.val_type == 2u)
        {
            kind_desc = "IEEE-754 64-bit double";
        }
        else
        {
            kind_desc = "value type " + std::to_string(vt.val_type);
        }
        return sig_error(filename, vt.line, msg_name, vt.sig_name,
                         "DBC " + kind_desc + " signals (SIG_VALTYPE_ " + std::to_string(vt.val_type) +
                             ") are not supported");
    }

    // Build quick signal lookup map per (raw_id, sig_name) and reject duplicate signal names.
    std::unordered_map<std::uint64_t, std::unordered_map<std::string, std::pair<std::size_t, std::size_t>>> sig_lookup;
    for (std::size_t mi = 0; mi < st.messages.size(); ++mi)
    {
        auto& msg = st.messages[mi];
        std::unordered_set<std::string> seen_sigs;
        for (std::size_t si = 0; si < msg.signals.size(); ++si)
        {
            const auto& sig = msg.signals[si];
            if (!seen_sigs.insert(sig.name).second)
            {
                return msg_error(filename, sig.line, msg.name, "duplicate signal name '" + sig.name + "'");
            }
            sig_lookup[msg.raw_id][sig.name] = {mi, si};
        }
    }

    auto find_sig = [&](std::uint64_t raw_id, const std::string& sig_name) -> std::pair<DbcMessage*, DbcSignal*> {
        const auto mit = sig_lookup.find(raw_id);
        if (mit == sig_lookup.end())
        {
            return {nullptr, nullptr};
        }
        const auto sit = mit->second.find(sig_name);
        if (sit == mit->second.end())
        {
            return {nullptr, nullptr};
        }
        auto& msg = st.messages[sit->second.first];
        return {&msg, &msg.signals[sit->second.second]};
    };

    for (const auto& cm : st.pending_cm_bo)
    {
        if (const auto it = st.by_raw_id.find(cm.raw_id); it != st.by_raw_id.end())
        {
            st.messages[it->second].comment = cm.comment;
        }
    }
    for (const auto& cm : st.pending_cm_sg)
    {
        if (auto [msg, sig] = find_sig(cm.raw_id, cm.sig_name); sig != nullptr)
        {
            sig->comment = cm.comment;
        }
    }
    for (const auto& vf : st.pending_vframe)
    {
        if (const auto it = st.by_raw_id.find(vf.raw_id); it != st.by_raw_id.end())
        {
            st.messages[it->second].vframe_format = vf.value;
        }
    }
    for (const auto& spn : st.pending_spn)
    {
        auto [msg, sig] = find_sig(spn.raw_id, spn.sig_name);
        if (sig == nullptr)
        {
            continue;
        }
        std::int64_t spn_val = 0;
        if (!parse_i64_decimal(spn.raw_text, spn_val) || spn_val < 0 || spn_val > 0xFFFFFFFFLL)
        {
            return sig_error(filename, spn.line, msg->name, spn.sig_name,
                             "SPN " + spn.raw_text + " out of uint32 range");
        }
        sig->spn = static_cast<std::uint32_t>(spn_val);
    }

    for (const auto& val : st.pending_val)
    {
        auto [msg, sig] = find_sig(val.raw_id, val.sig_name);
        if (sig == nullptr)
        {
            continue;
        }
        Cursor vc{val.items_body, 0};
        while (true)
        {
            vc.skip_ws();
            if (vc.eof())
            {
                break;
            }
            std::string_view int_tok;
            std::string_view label_raw;
            if (!vc.read_int_token(int_tok) || (vc.skip_ws() == 0) || !vc.read_quoted(label_raw))
            {
                if (!vc.eof())
                {
                    ++vc.pos;
                }
                continue;
            }
            std::uint64_t raw_sext = 0;
            bool fits = false;
            if (sig->is_signed)
            {
                std::int64_t sv = 0;
                if (parse_i64_decimal(int_tok, sv) && sv >= detail::lowest_signed_raw(sig->length) &&
                    sv <= detail::highest_signed_raw(sig->length))
                {
                    raw_sext = static_cast<std::uint64_t>(sv);
                    fits = true;
                }
            }
            else
            {
                std::string_view body = int_tok;
                const bool neg = (!body.empty() && body.front() == '-');
                if (neg)
                {
                    body.remove_prefix(1);
                }
                std::uint64_t uv = 0;
                if (parse_u64_decimal(body, uv) && (!neg || uv == 0u) && uv <= detail::highest_unsigned_raw(sig->length))
                {
                    raw_sext = uv;
                    fits = true;
                }
            }
            if (!fits)
            {
                return sig_error(filename, val.line, msg->name, val.sig_name,
                                 "VAL_ entry " + std::string(int_tok) + " does not fit in " +
                                     std::to_string(sig->length) + "-bit " + (sig->is_signed ? "signed" : "unsigned") +
                                     " signal");
            }
            std::string desc = unescape_dbc_string(label_raw);
            if (desc.empty())
            {
                desc = "value_" + detail::format_raw_decimal(raw_sext, sig->is_signed);
            }
            sig->val_entries[raw_sext] = std::move(desc);
        }
    }

    return std::nullopt;
}

ParseDocumentResult build_document(std::string_view filename, DbcMode mode, const ParsedDbcState& st)
{
    const std::optional<std::string>& protocol_type =
        st.protocol_type_explicit.has_value() ? st.protocol_type_explicit : st.protocol_type_default;

    DefinitionDocument doc{};
    doc.source_name = std::string(filename);
    doc.messages.reserve(st.messages.size());

    for (const auto& msg : st.messages)
    {
        const bool as_j1939 = is_j1939_message(msg, protocol_type, mode);
        if (as_j1939)
        {
            if (!msg.extended)
            {
                return msg_error(filename, msg.line, msg.name,
                                 "standard 11-bit ID " + detail::format_hex(msg.can_id, 3) +
                                     " cannot be converted in mode='j1939'");
            }
            if (msg.length > kMaxJ1939Length)
            {
                return msg_error(filename, msg.line, msg.name,
                                 "length " + std::to_string(msg.length) + " exceeds J1939 max " +
                                     std::to_string(kMaxJ1939Length));
            }
        }
        else if (msg.length > kMaxRawLength)
        {
            return msg_error(filename, msg.line, msg.name,
                             "length " + std::to_string(msg.length) + " exceeds CAN/CAN-FD max " +
                                 std::to_string(kMaxRawLength));
        }

        const auto msg_len_u32 = static_cast<std::uint32_t>(msg.length);
        const std::uint32_t msg_bits = msg_len_u32 * 8u;
        std::unordered_map<std::uint32_t, std::string> used_bits;

        MessageDef msg_def{};
        msg_def.name = msg.name;
        msg_def.comment = msg.comment;
        msg_def.kind = as_j1939 ? MatchKind::J1939 : MatchKind::Raw;
        msg_def.length = msg_len_u32;

        if (as_j1939)
        {
            const auto decoded = decode_j1939_29bit(msg.can_id);
            msg_def.pgn = decoded.pgn;
            if (decoded.sa != j1939::kNullAddress && decoded.sa != j1939::kGlobalAddress)
            {
                msg_def.sa = decoded.sa;
            }
            if (decoded.pdu1 && decoded.da && *decoded.da != j1939::kNullAddress &&
                *decoded.da != j1939::kGlobalAddress)
            {
                msg_def.da = *decoded.da;
            }
        }
        else
        {
            msg_def.can_id = msg.can_id;
            msg_def.extended = msg.extended;
        }

        msg_def.signals.reserve(msg.signals.size());
        for (const auto& sig : msg.signals)
        {
            const j1939::codec::SignalLayout tmp_layout{
                .start_bit = sig.start_bit,
                .length = sig.length,
                .byte_order = sig.byte_order,
                .is_signed = sig.is_signed,
            };
            if (msg_bits == 0u || sig.start_bit >= msg_bits || j1939::codec::end_byte(tmp_layout) > msg_len_u32)
            {
                return sig_error(filename, sig.line, msg.name, sig.name,
                                 "does not fit in message length (" + std::to_string(msg_len_u32) + " bytes)");
            }
            for (const std::uint32_t b : detail::bit_positions_msb_first(tmp_layout))
            {
                if (b >= msg_bits)
                {
                    return sig_error(filename, sig.line, msg.name, sig.name,
                                     "does not fit in message length (" + std::to_string(msg_len_u32) + " bytes)");
                }
                const auto [it, inserted] = used_bits.emplace(b, sig.name);
                if (!inserted)
                {
                    return sig_error(filename, sig.line, msg.name, sig.name,
                                     "overlaps signal '" + it->second + "' at bit " + std::to_string(b));
                }
            }

            BigInt lo_raw = sig.is_signed ? BigInt::from_i64(detail::lowest_signed_raw(sig.length)) : BigInt::from_u64(0);
            BigInt hi_raw = sig.is_signed ? BigInt::from_i64(detail::highest_signed_raw(sig.length))
                                          : BigInt::from_u64(detail::highest_unsigned_raw(sig.length));

            const bool unconstrained = sig.phys_min.is_zero() && sig.phys_max.is_zero();
            if (!unconstrained)
            {
                if (Decimal::compare(sig.phys_min, sig.phys_max) > 0)
                {
                    return sig_error(filename, sig.line, msg.name, sig.name,
                                     "min (" + std::to_string(sig.phys_min.as_double) + ") must be <= max (" +
                                         std::to_string(sig.phys_max.as_double) + ")");
                }
                const auto [min_floor, min_ceil] = exact_div_sub_bounds(sig.phys_min, sig.offset, sig.scale);
                const auto [max_floor, max_ceil] = exact_div_sub_bounds(sig.phys_max, sig.offset, sig.scale);
                const BigInt& bound_lo = sig.scale.is_positive() ? min_ceil : max_ceil;
                const BigInt& bound_hi = sig.scale.is_positive() ? max_floor : min_floor;
                if (BigInt::compare(bound_lo, lo_raw) > 0)
                {
                    lo_raw = bound_lo;
                }
                if (BigInt::compare(bound_hi, hi_raw) < 0)
                {
                    hi_raw = bound_hi;
                }
                if (BigInt::compare(lo_raw, hi_raw) > 0)
                {
                    return sig_error(filename, sig.line, msg.name, sig.name,
                                     "valid raw range is empty for [" + std::to_string(sig.phys_min.as_double) + "|" +
                                         std::to_string(sig.phys_max.as_double) + "]");
                }
            }

            std::uint64_t raw_min_u64 =
                sig.is_signed ? static_cast<std::uint64_t>(lo_raw.to_i64_unchecked()) : lo_raw.to_u64_unchecked();
            std::uint64_t raw_max_u64 =
                sig.is_signed ? static_cast<std::uint64_t>(hi_raw.to_i64_unchecked()) : hi_raw.to_u64_unchecked();

            std::vector<EnumeratorDef> enumerators;
            enumerators.reserve(sig.val_entries.size());
            for (const auto& [raw_v, label] : sig.val_entries)
            {
                enumerators.push_back(EnumeratorDef{.name = label, .value = raw_v});
            }
            std::sort(enumerators.begin(), enumerators.end(),
                      [&](const EnumeratorDef& a, const EnumeratorDef& b) {
                          return sig.is_signed ? (static_cast<std::int64_t>(a.value) < static_cast<std::int64_t>(b.value))
                                               : (a.value < b.value);
                      });

            const bool pure_enum = !enumerators.empty() && !sig.is_signed && sig.scale.equals_one() &&
                                   sig.offset.is_zero() && sig.unit.empty() && unconstrained;
            if (pure_enum)
            {
                raw_min_u64 = enumerators.front().value;
                raw_max_u64 = enumerators.back().value;
            }

            SignalDef sig_def{};
            sig_def.name = sig.name;
            sig_def.kind = pure_enum ? SignalKind::Enum : SignalKind::Numeric;
            sig_def.unit = sig.unit;
            sig_def.spn = sig.spn;
            sig_def.comment = sig.comment;
            sig_def.enumerators = std::move(enumerators);
            sig_def.layout = j1939::codec::SignalLayout{
                .start_bit = sig.start_bit,
                .length = sig.length,
                .byte_order = sig.byte_order,
                .is_signed = sig.is_signed,
                .scale = sig.scale.as_double,
                .offset = sig.offset.as_double,
                .raw_min = raw_min_u64,
                .raw_max = raw_max_u64,
            };
            msg_def.signals.push_back(std::move(sig_def));
        }

        doc.messages.push_back(std::move(msg_def));
    }

    std::string validation_error;
    if (!validate_document(doc, validation_error))
    {
        return ParseDocumentResult{std::nullopt, std::move(validation_error)};
    }
    return ParseDocumentResult{std::move(doc), {}};
}

} // namespace

ParseDocumentResult parse_dbc_to_document(std::string_view dbc_text, std::string_view filename, DbcMode mode)
{
    if (mode != DbcMode::Auto && mode != DbcMode::Raw && mode != DbcMode::J1939)
    {
        return ParseDocumentResult{std::nullopt, std::string(filename) + ": invalid DbcMode"};
    }

    std::string normalized;
    std::string enc_error;
    if (!normalize_encoding_and_bom(dbc_text, normalized, enc_error))
    {
        return ParseDocumentResult{std::nullopt, std::string(filename) + ": " + enc_error};
    }
    const auto lex = iter_dbc_statements(normalized);
    if (lex.unterminated_quote_line)
    {
        return dbc_error(filename, *lex.unterminated_quote_line, "unterminated quoted string");
    }
    const auto& statements = lex.statements;

    ParsedDbcState st{};
    std::optional<std::size_t> current_msg_idx{};
    bool skipping_independent = false;
    bool in_ns_block = false;

    for (std::size_t idx = 0; idx < statements.size(); ++idx)
    {
        const auto& stmt = statements[idx];
        const std::size_t line_no = stmt.line;
        if (is_ns_section_header(stmt.text))
        {
            current_msg_idx.reset();
            skipping_independent = false;
            in_ns_block = true;
            continue;
        }
        if (in_ns_block)
        {
            if (is_ns_symbol_line(stmt.text))
            {
                continue;
            }
            in_ns_block = false;
        }

        Cursor c{stmt.text, 0};
        c.skip_ws();
        if (c.eof())
        {
            continue;
        }

        std::string_view keyword;
        const bool has_ident_kw = c.read_ident(keyword);
        const std::size_t kw_end = c.pos;
        const bool kw_word_boundary = has_ident_kw && (c.eof() || detail::is_ascii_space(c.peek()));

        // Recognize `SIG_VALTYPE_` as a standalone identifier at declaration position even if
        // immediately followed by `;` or `:` (e.g. `SIG_VALTYPE_;`, `SIG_VALTYPE_: 1;`), while
        // ignoring identifier substrings such as `MY_SIG_VALTYPE_` or `SIG_VALTYPE_2`.
        if (has_ident_kw && keyword == "SIG_VALTYPE_")
        {
            current_msg_idx.reset();
            skipping_independent = false;
            if (auto err = parse_sig_valtype_declaration(statements, idx, c.pos, line_no, filename, st))
            {
                return *err;
            }
            continue;
        }

        if (kw_word_boundary && keyword == "BO_")
        {
            if (auto err = parse_bo_statement(c, filename, line_no, st, current_msg_idx, skipping_independent))
            {
                return *err;
            }
            continue;
        }

        if (kw_word_boundary && keyword == "SG_")
        {
            if (skipping_independent)
            {
                // Skip `SG_` + signal name only when followed by valid `SG_` `[mux] : <start_bit>|`
                // syntax so an orphan signal literally named `SIG_VALTYPE_` is preserved while any
                // smuggled or trailing `SIG_VALTYPE_` declaration is caught.
                std::size_t scan_from = kw_end;
                if (c.skip_ws() > 0)
                {
                    std::string_view orphan_name;
                    if (c.read_ident(orphan_name))
                    {
                        const std::size_t after_orphan = c.pos;
                        const std::size_t ws_after = c.skip_ws();
                        if (!c.eof() && c.peek() != ':' && ws_after > 0 && (c.peek() == 'm' || c.peek() == 'M'))
                        {
                            ++c.pos;
                            while (!c.eof() && is_digit(c.peek()))
                            {
                                ++c.pos;
                            }
                            if (!c.eof() && (c.peek() == 'm' || c.peek() == 'M'))
                            {
                                ++c.pos;
                            }
                            c.skip_ws();
                        }
                        std::string_view start_tok;
                        if (c.consume_char(':') && (c.skip_ws(), c.read_uint_token(start_tok)) &&
                            (c.skip_ws(), c.consume_char('|')))
                        {
                            scan_from = after_orphan;
                        }
                    }
                }
                if (const auto trailing =
                        find_trailing_sig_valtype(statements, idx, scan_from, TrailingScanMode::IdentList))
                {
                    skipping_independent = false;
                    if (auto err = parse_sig_valtype_declaration(statements, idx, trailing->pos,
                                                                 line_no + trailing->line_offset, filename, st))
                    {
                        return *err;
                    }
                }
                continue;
            }
            if (!current_msg_idx)
            {
                return dbc_error(filename, line_no, "SG_ signal appears outside any BO_ message");
            }
            if (auto err = parse_sg_statement(c, filename, line_no, st.messages[*current_msg_idx]))
            {
                return *err;
            }
            if (const auto trailing = find_trailing_sig_valtype(statements, idx, c.pos, TrailingScanMode::IdentList))
            {
                current_msg_idx.reset();
                skipping_independent = false;
                if (auto err = parse_sig_valtype_declaration(statements, idx, trailing->pos,
                                                             line_no + trailing->line_offset, filename, st))
                {
                    return *err;
                }
            }
            continue;
        }

        // Any non-SG_ statement ends the current BO_ block.
        current_msg_idx.reset();
        skipping_independent = false;

        if (kw_word_boundary && keyword == "SG_MUL_VAL_")
        {
            std::uint64_t raw_id = 0;
            std::string_view sig_name;
            if ((c.skip_ws() > 0) && c.read_u64(raw_id) && (c.skip_ws() > 0) && c.read_ident(sig_name) &&
                (c.eof() || !is_ident_char(c.peek())))
            {
                st.pending_mul_val.push_back(PendingMulVal{line_no, raw_id, std::string(sig_name)});
                if (raw_id == kIndependentSigMsgId)
                {
                    std::size_t scan_from = kw_end;
                    Cursor look{stmt.text, c.pos};
                    std::string_view mux_switch, range_lo, range_hi;
                    if ((look.skip_ws() > 0) && look.read_ident(mux_switch))
                    {
                        const std::size_t after_switch = look.pos;
                        if ((look.skip_ws() > 0) && look.read_uint_token(range_lo))
                        {
                            look.skip_ws();
                            if (look.consume_char('-'))
                            {
                                look.skip_ws();
                                if (look.read_uint_token(range_hi) && (look.eof() || !is_ident_char(look.peek())))
                                {
                                    scan_from = after_switch;
                                }
                            }
                        }
                    }
                    if (const auto trailing =
                            find_trailing_sig_valtype(statements, idx, scan_from, TrailingScanMode::OtherSemi))
                    {
                        if (auto err = parse_sig_valtype_declaration(statements, idx, trailing->pos,
                                                                     line_no + trailing->line_offset, filename, st))
                        {
                            return *err;
                        }
                    }
                }
            }
            else
            {
                return dbc_error(filename, line_no,
                                 "extended DBC multiplexing (SG_MUL_VAL_) is not supported; "
                                 "split into separate messages with 'selector' in YAML");
            }
            continue;
        }

        if (kw_word_boundary && keyword == "VAL_")
        {
            std::string_view raw_id_tok;
            std::string_view sig_name;
            if ((c.skip_ws() > 0) && c.read_uint_token(raw_id_tok) && (c.skip_ws() > 0) && c.read_ident(sig_name) &&
                (c.skip_ws() > 0))
            {
                const std::size_t body_start = c.pos;
                const std::size_t scan_from = is_val_items_start(stmt.text, body_start) ? body_start : kw_end;
                if (const auto trailing =
                        find_trailing_sig_valtype(statements, idx, scan_from, TrailingScanMode::OtherSemi))
                {
                    if (auto err = parse_sig_valtype_declaration(statements, idx, trailing->pos,
                                                                 line_no + trailing->line_offset, filename, st))
                    {
                        return *err;
                    }
                    continue;
                }
                std::string_view body = c.s.substr(body_start);
                std::uint64_t raw_id = 0;
                if (strip_trailing_semicolon(body) && parse_u64_decimal(raw_id_tok, raw_id))
                {
                    st.pending_val.push_back(PendingVal{line_no, raw_id, std::string(sig_name), std::string(body)});
                }
                continue;
            }
        }
        else if (kw_word_boundary && keyword == "CM_")
        {
            std::string_view target;
            if ((c.skip_ws() > 0) && c.read_non_ws(target))
            {
                if (target == "BO_")
                {
                    std::uint64_t raw_id = 0;
                    std::string_view text_raw;
                    if ((c.skip_ws() > 0) && c.read_u64(raw_id) && (c.skip_ws() > 0) && c.read_quoted(text_raw) &&
                        check_end_semicolon(c))
                    {
                        st.pending_cm_bo.push_back(PendingCmBo{raw_id, unescape_dbc_string(text_raw)});
                        continue;
                    }
                }
                else if (target == "SG_")
                {
                    std::uint64_t raw_id = 0;
                    std::string_view sig_name, text_raw;
                    if ((c.skip_ws() > 0) && c.read_u64(raw_id) && (c.skip_ws() > 0) && c.read_ident(sig_name) &&
                        (c.skip_ws() > 0) && c.read_quoted(text_raw) && check_end_semicolon(c))
                    {
                        st.pending_cm_sg.push_back(
                            PendingCmSg{raw_id, std::string(sig_name), unescape_dbc_string(text_raw)});
                        continue;
                    }
                }
            }
        }
        else if (kw_word_boundary && keyword == "BA_DEF_DEF_")
        {
            std::string_view attr_name, attr_val;
            if ((c.skip_ws() > 0) && c.read_quoted(attr_name) && (c.skip_ws() > 0) && c.read_quoted(attr_val) &&
                check_end_semicolon(c))
            {
                if (attr_name == "ProtocolType")
                {
                    st.protocol_type_default = unescape_dbc_string(attr_val);
                }
                continue;
            }
        }
        else if (kw_word_boundary && keyword == "BA_")
        {
            if (parse_ba_statement(c, line_no, st))
            {
                continue;
            }
        }

        // Unified quote-aware fallback for `VERSION`, `BS_:`, `BU_:`, non-header `NS_:`,
        // unknown keywords, and semicolon-less / partial statements that may carry a trailing `SIG_VALTYPE_`.
        TrailingScanMode scan_mode = TrailingScanMode::OtherSemi;
        if (has_ident_kw)
        {
            if (keyword == "VERSION" || keyword == "BS_" || keyword == "NS_")
            {
                scan_mode = TrailingScanMode::Strict;
            }
            else if (keyword == "BU_")
            {
                scan_mode = TrailingScanMode::IdentList;
            }
            else if (kw_word_boundary &&
                     (keyword == "BA_" || keyword == "BA_REL_" || keyword == "BA_SGTYPE_" || keyword == "CAT_"))
            {
                scan_mode = TrailingScanMode::AttrSemi;
            }
        }
        const std::size_t scan_from = fallback_scan_from(stmt.text, keyword, kw_end, kw_word_boundary);
        if (const auto trailing = find_trailing_sig_valtype(statements, idx, scan_from, scan_mode))
        {
            if (auto err = parse_sig_valtype_declaration(statements, idx, trailing->pos,
                                                         line_no + trailing->line_offset, filename, st))
            {
                return *err;
            }
        }
    }

    if (auto err = apply_pending_metadata(filename, st))
    {
        return *err;
    }
    return build_document(filename, mode, st);
}

} // namespace vehicle_sil::can_codec
