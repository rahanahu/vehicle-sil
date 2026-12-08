// SPDX-License-Identifier: MIT
//
// Top-level and message-level canonical JSON definition schema parser (schema_version == 1).
#include "schema_internal.hpp"

#include <cstdint>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <utility>

namespace vehicle_sil::can_codec {
namespace {

using json::JsonValue;

bool parse_message(const JsonValue& val, std::string_view where, MessageDef& out, std::string& error)
{
    const auto* obj = val.as_object();
    if (!obj)
    {
        error = std::string(where) + ": expected object";
        return false;
    }
    if (!detail::check_allowed_keys(*obj, where,
                                    {"name", "kind", "can_id", "extended", "pgn", "sa", "da", "length", "comment",
                                     "selector", "signals"},
                                    error))
    {
        return false;
    }
    const auto* name_v = obj->find("name");
    if (!name_v || !name_v->as_string() || name_v->as_string()->empty())
    {
        error = std::string(where) + ".name: required non-empty string";
        return false;
    }
    out.name = *name_v->as_string();
    const std::string msg_where = std::string(where) + " (" + out.name + ")";

    const auto* kind_v = obj->find("kind");
    if (!kind_v || !kind_v->as_string() || (*kind_v->as_string() != "raw" && *kind_v->as_string() != "j1939"))
    {
        error = msg_where + ".kind: required 'raw' or 'j1939'";
        return false;
    }
    out.kind = (*kind_v->as_string() == "raw") ? MatchKind::Raw : MatchKind::J1939;

    if (const auto* comment_v = obj->find("comment"); comment_v && !comment_v->is_null())
    {
        if (!comment_v->as_string())
        {
            error = msg_where + ".comment: expected string";
            return false;
        }
        out.comment = *comment_v->as_string();
    }

    const auto* len_v = obj->find("length");
    if (!len_v)
    {
        error = msg_where + ".length: required integer";
        return false;
    }
    const std::int64_t max_len = (out.kind == MatchKind::Raw) ? 64 : static_cast<std::int64_t>(j1939::kMaxTransportLength);
    std::int64_t msg_len = 0;
    if (!detail::parse_int_range(*len_v, msg_where + ".length", 0, max_len, msg_len, error))
    {
        return false;
    }
    out.length = static_cast<std::uint32_t>(msg_len);

    if (out.kind == MatchKind::Raw)
    {
        if ((obj->find("pgn") && !obj->find("pgn")->is_null()) || (obj->find("sa") && !obj->find("sa")->is_null()) ||
            (obj->find("da") && !obj->find("da")->is_null()))
        {
            error = msg_where + ": 'pgn', 'sa', and 'da' are not valid for kind='raw'";
            return false;
        }
        const auto* id_v = obj->find("can_id");
        const auto* ext_v = obj->find("extended");
        if (!id_v || !ext_v || !ext_v->as_bool())
        {
            error = msg_where + ": kind='raw' requires integer 'can_id' and boolean 'extended'";
            return false;
        }
        out.extended = *ext_v->as_bool();
        const std::int64_t max_id = out.extended ? can::kMaxExtendedId : can::kMaxStandardId;
        std::int64_t can_id = 0;
        if (!detail::parse_int_range(*id_v, msg_where + ".can_id", 0, max_id, can_id, error))
        {
            return false;
        }
        out.can_id = static_cast<std::uint32_t>(can_id);
    }
    else
    {
        if ((obj->find("can_id") && !obj->find("can_id")->is_null()) ||
            (obj->find("extended") && !obj->find("extended")->is_null()))
        {
            error = msg_where + ": 'can_id' and 'extended' are not valid for kind='j1939'";
            return false;
        }
        const auto* pgn_v = obj->find("pgn");
        if (!pgn_v)
        {
            error = msg_where + ".pgn: required integer for kind='j1939'";
            return false;
        }
        std::int64_t pgn_val = 0;
        if (!detail::parse_int_range(*pgn_v, msg_where + ".pgn", 0, 0x3FFFF, pgn_val, error))
        {
            return false;
        }
        const j1939::Pgn pgn{static_cast<std::uint32_t>(pgn_val)};
        if (!pgn.is_valid())
        {
            error = msg_where + ".pgn: " + detail::format_hex(pgn.value(), 4) +
                    " is a PDU1 PGN and its low byte (PS) must be 0";
            return false;
        }
        out.pgn = pgn.value();

        if (const auto* sa_v = obj->find("sa"); sa_v && !sa_v->is_null())
        {
            std::int64_t sa = 0;
            if (!detail::parse_int_range(*sa_v, msg_where + ".sa", 0, 0xFF, sa, error))
            {
                return false;
            }
            out.sa = static_cast<std::uint8_t>(sa);
        }
        if (const auto* da_v = obj->find("da"); da_v && !da_v->is_null())
        {
            if (pgn.is_pdu2())
            {
                error = msg_where + ".da: destination address filter is only valid for PDU1 PGNs (PF < 0xF0), " +
                        "not PDU2 PGN " + detail::format_hex(pgn.value(), 4);
                return false;
            }
            std::int64_t da = 0;
            if (!detail::parse_int_range(*da_v, msg_where + ".da", 0, 0xFF, da, error))
            {
                return false;
            }
            out.da = static_cast<std::uint8_t>(da);
        }
    }

    std::unordered_map<std::uint32_t, std::string> used_bits;
    auto claim_bits = [&](const std::string& owner, const j1939::codec::SignalLayout& layout) -> bool {
        for (const std::uint32_t pos : detail::bit_positions_msb_first(layout))
        {
            const auto [it, inserted] = used_bits.emplace(pos, owner);
            if (!inserted)
            {
                error = msg_where + ": " + owner + " overlaps " + it->second + " at bit " + std::to_string(pos);
                return false;
            }
        }
        return true;
    };

    if (const auto* sel_v = obj->find("selector"); sel_v && !sel_v->is_null())
    {
        if (!sel_v->as_object())
        {
            error = msg_where + ".selector: expected object or null";
            return false;
        }
        SelectorDef sel{};
        if (!detail::parse_selector(*sel_v->as_object(), msg_where + ".selector", out.length, sel, error) ||
            !claim_bits("selector", sel.layout))
        {
            return false;
        }
        out.selector = sel;
    }

    if (const auto* sigs_v = obj->find("signals"); sigs_v && !sigs_v->is_null())
    {
        const auto* arr = sigs_v->as_array();
        if (!arr)
        {
            error = msg_where + ".signals: expected array";
            return false;
        }
        std::unordered_set<std::string> sig_names;
        out.signals.reserve(arr->size());
        for (std::size_t i = 0; i < arr->size(); ++i)
        {
            SignalDef sig{};
            if (!detail::parse_signal((*arr)[i], msg_where + ".signals[" + std::to_string(i) + "]", out.length, sig,
                                      error))
            {
                return false;
            }
            if (!sig_names.insert(sig.name).second)
            {
                error = msg_where + ": duplicate signal name '" + sig.name + "'";
                return false;
            }
            if (!claim_bits("signal '" + sig.name + "'", sig.layout))
            {
                return false;
            }
            out.signals.push_back(std::move(sig));
        }
    }
    return true;
}

} // namespace

ParseDocumentResult parse_definition_json(std::string_view json_text, std::string_view fallback_filename)
{
    const auto parsed = json::parse_json(json_text);
    if (!parsed.ok())
    {
        return ParseDocumentResult{std::nullopt, parsed.error};
    }
    const auto* root = parsed.value->as_object();
    if (!root)
    {
        return ParseDocumentResult{std::nullopt, "definition root: expected JSON object"};
    }
    std::string error;
    if (!detail::check_allowed_keys(*root, "definition", {"schema_version", "source_name", "messages"}, error))
    {
        return ParseDocumentResult{std::nullopt, std::move(error)};
    }
    const auto* ver_v = root->find("schema_version");
    if (!ver_v)
    {
        return ParseDocumentResult{std::nullopt, "definition.schema_version: required integer (1)"};
    }
    std::int64_t version = 0;
    if (!detail::parse_int_range(*ver_v, "definition.schema_version", 1, 1, version, error))
    {
        return ParseDocumentResult{std::nullopt, std::move(error)};
    }

    DefinitionDocument doc{};
    doc.source_name = std::string(fallback_filename);
    if (const auto* src_v = root->find("source_name"); src_v && !src_v->is_null())
    {
        const auto* s = src_v->as_string();
        if (!s)
        {
            return ParseDocumentResult{std::nullopt, "definition.source_name: expected string"};
        }
        if (!s->empty())
        {
            doc.source_name = *s;
        }
    }

    const auto* msgs_v = root->find("messages");
    if (!msgs_v || !msgs_v->as_array())
    {
        return ParseDocumentResult{std::nullopt, "definition.messages: required array"};
    }
    const auto& arr = *msgs_v->as_array();
    std::unordered_set<std::string> msg_names;
    doc.messages.reserve(arr.size());
    for (std::size_t i = 0; i < arr.size(); ++i)
    {
        MessageDef msg{};
        if (!parse_message(arr[i], "messages[" + std::to_string(i) + "]", msg, error))
        {
            return ParseDocumentResult{std::nullopt, std::move(error)};
        }
        if (!msg_names.insert(msg.name).second)
        {
            return ParseDocumentResult{std::nullopt, "definition.messages: duplicate message name '" + msg.name + "'"};
        }
        doc.messages.push_back(std::move(msg));
    }
    return ParseDocumentResult{std::move(doc), {}};
}

bool validate_document(const DefinitionDocument& document, std::string& error)
{
    error.clear();
    std::unordered_set<std::string> msg_names;
    for (std::size_t i = 0; i < document.messages.size(); ++i)
    {
        const auto& msg = document.messages[i];
        const std::string where = "messages[" + std::to_string(i) + "]";
        if (msg.name.empty())
        {
            error = where + ".name: required non-empty string";
            return false;
        }
        const std::string msg_where = where + " (" + msg.name + ")";
        if (!msg_names.insert(msg.name).second)
        {
            error = "definition.messages: duplicate message name '" + msg.name + "'";
            return false;
        }
        if (msg.kind != MatchKind::Raw && msg.kind != MatchKind::J1939)
        {
            error = msg_where + ".kind: required 'raw' or 'j1939'";
            return false;
        }

        const std::uint32_t max_len =
            (msg.kind == MatchKind::Raw) ? 64u : static_cast<std::uint32_t>(j1939::kMaxTransportLength);
        if (msg.length > max_len)
        {
            error = msg_where + ".length: value " + std::to_string(msg.length) + " outside 0 .. " +
                    std::to_string(max_len);
            return false;
        }

        if (msg.kind == MatchKind::Raw)
        {
            if (msg.pgn != 0u || msg.sa.has_value() || msg.da.has_value())
            {
                error = msg_where + ": 'pgn', 'sa', and 'da' are not valid for kind='raw'";
                return false;
            }
            const std::uint32_t max_id = msg.extended ? can::kMaxExtendedId : can::kMaxStandardId;
            if (msg.can_id > max_id)
            {
                error = msg_where + ".can_id: value " + std::to_string(msg.can_id) + " outside 0 .. " +
                        std::to_string(max_id);
                return false;
            }
        }
        else
        {
            if (msg.can_id != 0u || msg.extended)
            {
                error = msg_where + ": 'can_id' and 'extended' are not valid for kind='j1939'";
                return false;
            }
            if (msg.pgn > 0x3FFFFu)
            {
                error = msg_where + ".pgn: value " + std::to_string(msg.pgn) + " outside 0 .. 262143";
                return false;
            }
            const j1939::Pgn pgn{msg.pgn};
            if (!pgn.is_valid())
            {
                error = msg_where + ".pgn: " + detail::format_hex(pgn.value(), 4) +
                        " is a PDU1 PGN and its low byte (PS) must be 0";
                return false;
            }
            if (msg.da && pgn.is_pdu2())
            {
                error = msg_where + ".da: destination address filter is only valid for PDU1 PGNs (PF < 0xF0), " +
                        "not PDU2 PGN " + detail::format_hex(pgn.value(), 4);
                return false;
            }
        }

        std::unordered_map<std::uint32_t, std::string> used_bits;
        auto claim_bits = [&](const std::string& owner, const j1939::codec::SignalLayout& layout) -> bool {
            for (const std::uint32_t pos : detail::bit_positions_msb_first(layout))
            {
                const auto [it, inserted] = used_bits.emplace(pos, owner);
                if (!inserted)
                {
                    error = msg_where + ": " + owner + " overlaps " + it->second + " at bit " + std::to_string(pos);
                    return false;
                }
            }
            return true;
        };

        if (msg.selector)
        {
            if (!detail::validate_selector(*msg.selector, msg_where + ".selector", msg.length, error) ||
                !claim_bits("selector", msg.selector->layout))
            {
                return false;
            }
        }

        std::unordered_set<std::string> sig_names;
        for (std::size_t s = 0; s < msg.signals.size(); ++s)
        {
            const auto& sig = msg.signals[s];
            if (!detail::validate_signal(sig, msg_where + ".signals[" + std::to_string(s) + "]", msg.length, error))
            {
                return false;
            }
            if (!sig_names.insert(sig.name).second)
            {
                error = msg_where + ": duplicate signal name '" + sig.name + "'";
                return false;
            }
            if (!claim_bits("signal '" + sig.name + "'", sig.layout))
            {
                return false;
            }
        }
    }
    return true;
}

} // namespace vehicle_sil::can_codec
