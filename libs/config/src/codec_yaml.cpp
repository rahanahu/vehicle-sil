// SPDX-License-Identifier: MIT
//
// Unified CAN/J1939 codec definition loader and Codec YAML -> can_codec::DefinitionDocument parser.
// Matches python/vehicle_sil_control/codec_yaml.py under the shared YAML 1.2 Core contract.
#include "vehicle_sil/config/codec_loader.hpp"

#include "codec_yaml_math.hpp"
#include "vehicle_sil/config/detail/yaml_contract.hpp"

#include <algorithm>
#include <cstdint>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <unordered_map>
#include <unordered_set>
#include <utility>
#include <vector>

namespace vehicle_sil::config {
namespace {

using namespace codec_yaml_detail;
using can_codec::DefinitionDocument;
using can_codec::EnumeratorDef;
using can_codec::MatchKind;
using can_codec::MessageDef;
using can_codec::ParseDiagnostic;
using can_codec::ParseDocumentResult;
using can_codec::SelectorDef;
using can_codec::SignalDef;
using can_codec::SignalKind;
using can_codec::SpecialValueDef;
using detail::YamlContractError;
using detail::YamlContractMode;
using detail::YamlContractOptions;
using detail::YamlContractResult;
using detail::YamlMapEntry;
using detail::YamlNode;
using j1939::codec::ByteOrder;

constexpr std::uint32_t kMaxRawLength = 64u;
constexpr std::uint32_t kMaxJ1939Length = static_cast<std::uint32_t>(j1939::kMaxTransportLength);
constexpr int kCodecFormat = 1;

std::string format_contract_error(const std::string& filename, const YamlContractError& err)
{
    std::string out = filename;
    if (err.location.line > 0)
    {
        out += ":" + std::to_string(err.location.line);
        if (err.location.column > 0)
        {
            out += ":" + std::to_string(err.location.column);
        }
    }
    out += " [" + err.code + "] ";
    if (!err.path.empty() && err.message.rfind(err.path, 0) != 0)
    {
        out += err.path + ": ";
    }
    out += err.message;
    return out;
}

struct SkipNodeError
{
};

class CodecYamlParser
{
public:
    CodecYamlParser(const YamlNode& root, std::string filename) : root_(root), filename_(std::move(filename)) {}

    [[nodiscard]] const std::vector<ParseDiagnostic>& errors() const noexcept { return errors_; }
    [[nodiscard]] std::vector<ParseDiagnostic> take_errors() noexcept { return std::move(errors_); }

    DefinitionDocument parse()
    {
        if (!root_.is_mapping())
        {
            fail(filename_, "expected a mapping with 'vehicle_sil_codec' and 'messages'", root_.location.line);
        }
        // Validate required format header first (matching Python check_format_version).
        const YamlNode* ver = root_.find("vehicle_sil_codec");
        if (ver == nullptr)
        {
            fail(loc(root_),
                 "[yaml-format-version] vehicle_sil_codec: missing required 'vehicle_sil_codec: " +
                     std::to_string(kCodecFormat) +
                     "' header; inspect legacy files with python3 -m vehicle_sil_control migrate-check <file> "
                     "(set PYTHONPATH=<tools>/python with PyYAML in prebuilt tools) before upgrading",
                 root_.location.line);
        }
        if (!ver->is_int())
        {
            fail(loc(*ver),
                 "[yaml-format-version] vehicle_sil_codec: expected integer " + std::to_string(kCodecFormat) +
                     " for 'vehicle_sil_codec', found '" + ver->raw + "'",
                 ver->location.line);
        }
        const std::optional<std::int64_t> v64 = ver->as_int64();
        if (!v64 || *v64 != kCodecFormat)
        {
            fail(loc(*ver),
                 "[yaml-format-version] vehicle_sil_codec: unsupported 'vehicle_sil_codec: " +
                     ver->int_value.canonical_decimal + "' (expected " + std::to_string(kCodecFormat) + ")",
                 ver->location.line);
        }

        const auto top = read_map_keys(
            root_, filename_, {"vehicle_sil_codec", "messages"},
            {"namespace", "indicators", "indicator_profiles", "fill"});

        if (const auto it = top.find("namespace"); it != top.end())
        {
            try
            {
                reject_null(*it->second, filename_ + ".namespace", "namespace", "a non-empty string");
                (void)read_non_empty_string(*it->second, filename_ + ".namespace");
            }
            catch (const CodecYamlError& e)
            {
                record_exception(e, it->second->location.line);
            }
        }
        if (const auto it = top.find("fill"); it != top.end())
        {
            try
            {
                reject_null(*it->second, filename_ + ".fill", "fill", "an integer from 0 to 255");
                if (it->second->is_sequence())
                {
                    fail(filename_ + ".fill", "the default fill is one byte (a list of bytes belongs to a message)",
                         it->second->location.line);
                }
                (void)read_int(*it->second, filename_ + ".fill", 0, 255);
            }
            catch (const CodecYamlError& e)
            {
                record_exception(e, it->second->location.line);
            }
        }

        auto profiles = builtin_profiles();
        std::set<std::string> defined_profiles;
        if (const auto it = top.find("indicator_profiles"); it != top.end())
        {
            try
            {
                reject_null(*it->second, filename_ + ".indicator_profiles", "indicator_profiles",
                            "a mapping of names to profiles");
                parse_profiles(*it->second, filename_ + ".indicator_profiles", profiles, defined_profiles);
            }
            catch (const SkipNodeError&)
            {
            }
            catch (const CodecYamlError& e)
            {
                record_exception(e, it->second->location.line);
            }
        }

        std::string default_profile = "none";
        if (const auto it = top.find("indicators"); it != top.end())
        {
            try
            {
                reject_null(*it->second, filename_ + ".indicators", "indicators", "a profile name");
                default_profile = read_profile_name(*it->second, filename_ + ".indicators", profiles);
            }
            catch (const CodecYamlError& e)
            {
                record_exception(e, it->second->location.line);
            }
        }

        const YamlNode& messages_node = *top.at("messages");
        if (!messages_node.is_sequence())
        {
            fail(filename_ + ".messages", "expected a list", messages_node.location.line);
        }

        DefinitionDocument out;
        out.source_name = filename_;
        std::unordered_set<std::string> seen_names;
        std::vector<InheritingSig> file_inheriting;

        for (std::size_t idx = 0; idx < messages_node.sequence_items.size(); ++idx)
        {
            const YamlNode& msg_node = *messages_node.sequence_items[idx];
            bool own_ind = false;
            std::vector<InheritingSig> msg_inheriting;
            try
            {
                MessageDef msg = parse_message(
                    msg_node, filename_ + ".messages[" + std::to_string(idx) + "]",
                    {default_profile, "the file"}, profiles, defined_profiles, own_ind, msg_inheriting);
                if (!seen_names.insert(msg.name).second)
                {
                    add_error(filename_, "duplicate message name '" + msg.name + "'", msg_node.location.line);
                }
                if (!own_ind)
                {
                    file_inheriting.insert(file_inheriting.end(), msg_inheriting.begin(), msg_inheriting.end());
                }
                out.messages.push_back(std::move(msg));
            }
            catch (const SkipNodeError&)
            {
            }
            catch (const CodecYamlError& e)
            {
                record_exception(e, msg_node.location.line);
            }
        }

        if (errors_.empty())
        {
            try
            {
                check_profile_used(filename_, default_profile, "file", file_inheriting, defined_profiles);
            }
            catch (const CodecYamlError& e)
            {
                const std::size_t ind_line =
                    top.contains("indicators") ? top.at("indicators")->location.line : root_.location.line;
                record_exception(e, ind_line);
            }
        }
        return out;
    }

private:
    void add_error(const std::string& where, const std::string& msg, std::size_t line) const
    {
        errors_.push_back(ParseDiagnostic{where + ": " + msg, line});
    }

    void record_exception(const CodecYamlError& e, std::size_t fallback_line = 0) const
    {
        errors_.push_back(ParseDiagnostic{e.what(), e.line > 0 ? e.line : fallback_line});
    }
    std::string loc(const YamlNode& n) const
    {
        if (n.location.line > 0)
        {
            return filename_ + ":" + std::to_string(n.location.line) +
                   (n.location.column > 0 ? ":" + std::to_string(n.location.column) : std::string{});
        }
        return filename_;
    }

    static void reject_null(const YamlNode& node, const std::string& where, std::string_view key,
                            std::string_view expected)
    {
        if (node.is_null())
        {
            fail(where, "null is not allowed for '" + std::string(key) + "'; omit '" + std::string(key) +
                            "' instead, or write " + std::string(expected),
                 node.location.line);
        }
    }

    std::map<std::string, const YamlNode*> read_map_keys(const YamlNode& node, const std::string& where,
                                                         const std::vector<std::string>& required,
                                                         const std::vector<std::string>& optional) const
    {
        if (!node.is_mapping())
        {
            fail(where, "expected a mapping", node.location.line);
        }
        std::set<std::string> allowed(required.begin(), required.end());
        allowed.insert(optional.begin(), optional.end());
        std::map<std::string, const YamlNode*> out;
        for (const YamlMapEntry& entry : node.mapping_entries)
        {
            const std::string& k = entry.key;
            if (!out.emplace(k, entry.value.get()).second)
            {
                add_error(where, "line " + std::to_string(entry.key_location.line) + ": duplicate key '" + k + "'",
                          entry.key_location.line);
                continue;
            }
            if (!allowed.contains(k))
            {
                add_error(where, "unknown key '" + k + "'", entry.key_location.line);
            }
        }
        bool missing_req = false;
        for (const std::string& req : required)
        {
            if (!out.contains(req))
            {
                add_error(where, "'" + req + "' is missing", node.location.line);
                missing_req = true;
            }
        }
        if (missing_req)
        {
            throw SkipNodeError{};
        }
        return out;
    }

    static std::string read_string(const YamlNode& node, const std::string& where)
    {
        if (!node.is_string())
        {
            fail(where, "expected a string" + (node.raw.empty() ? std::string{} : ", got '" + node.raw + "'"),
                 node.location.line);
        }
        return node.string_value;
    }

    static std::string read_non_empty_string(const YamlNode& node, const std::string& where)
    {
        const std::string s = read_string(node, where);
        if (s.empty())
        {
            fail(where, "expected a non-empty string", node.location.line);
        }
        return s;
    }

    static bool read_bool(const YamlNode& node, const std::string& where)
    {
        const std::optional<bool> b = node.as_bool();
        if (!b)
        {
            fail(where, "expected true or false", node.location.line);
        }
        return *b;
    }

    static Int128 read_int(const YamlNode& node, const std::string& where, Int128 low, Int128 high)
    {
        if (!node.is_int())
        {
            fail(where, "expected an integer" + (node.raw.empty() ? std::string{} : ", got '" + node.raw + "'"),
                 node.location.line);
        }
        Int128 val = 0;
        if (!parse_strict_int128(node.int_value.canonical_decimal, val))
        {
            fail(where, "integer '" + node.int_value.canonical_decimal + "' is outside " + int128_to_string(low) +
                            " .. " + int128_to_string(high),
                 node.location.line);
        }
        if (val < low || val > high)
        {
            fail(where, int128_to_string(val) + " is outside " + int128_to_string(low) + " .. " +
                            int128_to_string(high),
                 node.location.line);
        }
        return val;
    }

    static Rational read_number(const YamlNode& node, const std::string& where)
    {
        if (node.is_int())
        {
            Rational r;
            if (!parse_integer_rational(node.int_value.canonical_decimal, r))
            {
                fail(where, node.raw + " does not fit in a double", node.location.line);
            }
            return r;
        }
        if (node.is_real() || node.is_string())
        {
            const std::string_view text = node.is_real() ? std::string_view(node.raw) : std::string_view(node.string_value);
            Rational r;
            if (!parse_decimal_rational(text, /*allow_fraction=*/node.is_string(), r))
            {
                fail(where, "expected a finite number, got '" + std::string(text) + "'", node.location.line);
            }
            return r;
        }
        fail(where, "expected a number", node.location.line);
    }

    std::vector<std::pair<std::string, RawSpecialSpec>> parse_special_values_map(const YamlNode& node,
                                                                                 const std::string& where) const
    {
        if (!node.is_mapping())
        {
            fail(where, "expected a mapping of names to values");
        }
        constexpr Int128 kLow = -Int128::pow2(64u);
        constexpr Int128 kHigh = Int128::pow2(64u) - Int128{1};
        std::vector<std::pair<std::string, RawSpecialSpec>> out;
        std::set<std::string> seen;
        for (const YamlMapEntry& entry : node.mapping_entries)
        {
            const std::string& name = entry.key;
            if (!seen.insert(name).second)
            {
                fail(where, "duplicate special value '" + name + "'");
            }
            if (!is_special_name(name))
            {
                fail(where, "'" + name + "' is not a special value name (lowercase letters, digits, _)");
            }
            out.emplace_back(name, parse_one_special_spec(*entry.value, where + "." + name, kLow, kHigh));
        }
        return out;
    }

    RawSpecialSpec parse_one_special_spec(const YamlNode& node, const std::string& where, Int128 low, Int128 high) const
    {
        RawSpecialSpec spec;
        const YamlNode* val_node = &node;
        if (node.is_mapping())
        {
            const auto m = read_map_keys(node, where, {}, {"value", "range", "send"});
            const bool has_value = m.contains("value");
            const bool has_range = m.contains("range");
            if (has_value == has_range)
            {
                fail(where, "give either 'value' or 'range'");
            }
            if (const auto it = m.find("send"); it != m.end())
            {
                reject_null(*it->second, where + ".send", "send", "an integer");
                spec.send = read_int(*it->second, where + ".send", low, high);
            }
            val_node = has_value ? m.at("value") : m.at("range");
        }
        if (val_node->is_sequence())
        {
            if (val_node->sequence_items.size() != 2)
            {
                fail(where, "expected a value or [first, last]");
            }
            spec.first = read_int(*val_node->sequence_items[0], where, low, high);
            spec.last = read_int(*val_node->sequence_items[1], where, low, high);
        }
        else
        {
            spec.first = spec.last = read_int(*val_node, where, low, high);
        }
        return spec;
    }

    ProfileRule parse_rule(const YamlNode& node, const std::string& where) const
    {
        const auto m = read_map_keys(node, where, {"values"}, {"when"});
        ProfileRule rule;
        if (const auto it = m.find("when"); it != m.end())
        {
            reject_null(*it->second, where + ".when", "when", "a mapping with length or signed");
            const auto when = read_map_keys(*it->second, where + ".when", {}, {"length", "signed"});
            if (const auto lit = when.find("length"); lit != when.end())
            {
                reject_null(*lit->second, where + ".when.length", "length", "an integer or list of integers");
                std::set<std::uint8_t> lens;
                if (lit->second->is_sequence())
                {
                    for (const auto& c : lit->second->sequence_items)
                    {
                        lens.insert(static_cast<std::uint8_t>(read_int(*c, where + ".when.length", 1, 64).to_u64()));
                    }
                    if (lens.empty())
                    {
                        fail(where + ".when.length", "give at least one length");
                    }
                }
                else
                {
                    lens.insert(static_cast<std::uint8_t>(read_int(*lit->second, where + ".when.length", 1, 64).to_u64()));
                }
                rule.lengths = std::move(lens);
            }
            if (const auto sit = when.find("signed"); sit != when.end())
            {
                reject_null(*sit->second, where + ".when.signed", "signed", "true or false");
                rule.is_signed = read_bool(*sit->second, where + ".when.signed");
            }
        }
        const YamlNode& vnode = *m.at("values");
        reject_null(vnode, where + ".values", "values", "a mapping of names to values");
        rule.values = parse_special_values_map(vnode, where + ".values");
        return rule;
    }

    void parse_profiles(const YamlNode& node, const std::string& where,
                        std::map<std::string, std::vector<ProfileRule>>& profiles,
                        std::set<std::string>& defined) const
    {
        if (!node.is_mapping())
        {
            fail(where, "expected a mapping of names to profiles");
        }
        std::set<std::string> seen;
        for (const YamlMapEntry& entry : node.mapping_entries)
        {
            const std::string& name = entry.key;
            if (!seen.insert(name).second)
            {
                fail(where, "duplicate indicator profile '" + name + "'");
            }
            if (name.empty())
            {
                fail(where, "profile name must not be empty");
            }
            if (name == "none")
            {
                fail(where + ".none", "'none' cannot be redefined");
            }
            const std::string pw = where + "." + name;
            std::vector<ProfileRule> rules;
            if (entry.value->is_sequence())
            {
                for (std::size_t i = 0; i < entry.value->sequence_items.size(); ++i)
                {
                    rules.push_back(parse_rule(*entry.value->sequence_items[i], pw + "[" + std::to_string(i) + "]"));
                }
            }
            else
            {
                rules.push_back(parse_rule(*entry.value, pw));
            }
            profiles[name] = std::move(rules);
            defined.insert(name);
        }
    }

    static std::string read_profile_name(const YamlNode& node, const std::string& where,
                                         const std::map<std::string, std::vector<ProfileRule>>& profiles)
    {
        const std::string name = read_string(node, where);
        if (name != "none" && !profiles.contains(name))
        {
            std::string known;
            for (const auto& [k, _] : profiles)
            {
                known += (known.empty() ? "" : ", ") + k;
            }
            known += (known.empty() ? "" : ", ") + std::string("none");
            fail(where, "unknown profile '" + name + "' (known: " + known + ")", node.location.line);
        }
        return name;
    }

    static void parse_layout(const std::map<std::string, const YamlNode*>& m, const std::string& where,
                             std::uint32_t message_bits, std::uint32_t& start_bit, std::uint8_t& length,
                             ByteOrder& byte_order, std::vector<std::uint32_t>& bits)
    {
        if (message_bits == 0)
        {
            fail(where, "does not fit in a 0-byte message");
        }
        start_bit = static_cast<std::uint32_t>(
            read_int(*m.at("start_bit"), where + ".start_bit", 0, message_bits - 1).to_u64());
        length = static_cast<std::uint8_t>(read_int(*m.at("length"), where + ".length", 1, 64).to_u64());
        byte_order = ByteOrder::LittleEndian;
        if (const auto it = m.find("byte_order"); it != m.end())
        {
            reject_null(*it->second, where + ".byte_order", "byte_order", "'little' or 'big'");
            const std::string order = read_string(*it->second, where + ".byte_order");
            if (order == "big")
            {
                byte_order = ByteOrder::BigEndian;
            }
            else if (order != "little")
            {
                fail(where + ".byte_order", "expected 'little' or 'big'", it->second->location.line);
            }
        }
        bits = bit_positions(start_bit, length, byte_order == ByteOrder::BigEndian);
        const std::uint32_t max_bit = *std::max_element(bits.begin(), bits.end());
        if (max_bit >= message_bits)
        {
            fail(where, "does not fit in the message (" + std::to_string(message_bits / 8u) + " bytes)",
                 m.at("start_bit")->location.line);
        }
    }

    std::uint32_t parse_pgn(const std::map<std::string, const YamlNode*>& m, const std::string& where) const
    {
        std::vector<std::string> kinds;
        for (const char* k : {"pgn", "proprietary_a", "proprietary_b"})
        {
            if (m.contains(k))
            {
                kinds.emplace_back(k);
            }
        }
        if (kinds.size() != 1)
        {
            fail(where, "give exactly one of 'can_id', 'pgn', 'proprietary_a', or 'proprietary_b'");
        }
        const std::string& kind = kinds.front();
        if (kind == "pgn")
        {
            const YamlNode& pgn_node = *m.at("pgn");
            const auto pgn = static_cast<std::uint32_t>(read_int(pgn_node, where + ".pgn", 0, 0x3FFFF).to_u64());
            if (((pgn >> 8u) & 0xFFu) < 0xF0u && (pgn & 0xFFu) != 0u)
            {
                fail(where + ".pgn", hex_pgn(pgn) + " is a PDU1 group: its low byte must be 0",
                     pgn_node.location.line);
            }
            return pgn;
        }
        const YamlNode& node = *m.at(kind);
        if (kind == "proprietary_a")
        {
            // Explicit nullable shorthand: proprietary_a: null / proprietary_a: -> PGN 0xEF00 (data_page 0).
            std::uint32_t page = 0;
            if (!node.is_null())
            {
                const auto pm = read_map_keys(node, where + ".proprietary_a", {}, {"data_page"});
                if (const auto it = pm.find("data_page"); it != pm.end())
                {
                    reject_null(*it->second, where + ".proprietary_a.data_page", "data_page", "0 or 1");
                    page = static_cast<std::uint32_t>(
                        read_int(*it->second, where + ".proprietary_a.data_page", 0, 1).to_u64());
                }
            }
            return (page << 16u) | 0xEF00u;
        }
        // proprietary_b
        std::uint32_t ext = 0;
        std::uint32_t page = 0;
        if (node.is_mapping())
        {
            const auto pm = read_map_keys(node, where + ".proprietary_b", {"group_extension"}, {"data_page"});
            ext = static_cast<std::uint32_t>(
                read_int(*pm.at("group_extension"), where + ".proprietary_b.group_extension", 0, 255).to_u64());
            if (const auto it = pm.find("data_page"); it != pm.end())
            {
                reject_null(*it->second, where + ".proprietary_b.data_page", "data_page", "0 or 1");
                page = static_cast<std::uint32_t>(
                    read_int(*it->second, where + ".proprietary_b.data_page", 0, 1).to_u64());
            }
        }
        else
        {
            ext = static_cast<std::uint32_t>(read_int(node, where + ".proprietary_b", 0, 255).to_u64());
        }
        return (page << 16u) | 0xFF00u | ext;
    }

    SignalDef parse_signal(const YamlNode& node, const std::string& raw_where,
                           const std::pair<std::string, std::string>& inherited,
                           const std::map<std::string, std::vector<ProfileRule>>& profiles,
                           std::uint32_t message_bits, std::vector<std::uint32_t>& out_bits,
                           bool& out_inherits, bool& out_inherited_match) const
    {
        const auto m = read_map_keys(
            node, raw_where, {"name", "start_bit", "length"},
            {"byte_order", "signed", "scale", "offset", "min", "max", "unit", "indicators",
             "special_values", "not_available", "error", "spn", "values", "comment"});

        const std::string sig_name = read_non_empty_string(*m.at("name"), raw_where + ".name");
        const std::string where = raw_where + " (" + sig_name + ")";

        std::uint32_t start_bit = 0;
        std::uint8_t length = 1;
        ByteOrder byte_order = ByteOrder::LittleEndian;
        parse_layout(m, where, message_bits, start_bit, length, byte_order, out_bits);

        const bool is_signed = [&]() {
            if (const auto it = m.find("signed"); it != m.end())
            {
                reject_null(*it->second, where + ".signed", "signed", "true or false");
                return read_bool(*it->second, where + ".signed");
            }
            return false;
        }();
        const Rational scale = [&]() {
            if (const auto it = m.find("scale"); it != m.end())
            {
                reject_null(*it->second, where + ".scale", "scale", "a number");
                return read_number(*it->second, where + ".scale");
            }
            return Rational::from_int(1);
        }();
        const Rational offset = [&]() {
            if (const auto it = m.find("offset"); it != m.end())
            {
                reject_null(*it->second, where + ".offset", "offset", "a number");
                return read_number(*it->second, where + ".offset");
            }
            return Rational::from_int(0);
        }();
        if (scale.is_zero())
        {
            fail(where + ".scale", "must not be 0", m.at("scale")->location.line);
        }
        const std::string unit = [&]() {
            if (const auto it = m.find("unit"); it != m.end())
            {
                reject_null(*it->second, where + ".unit", "unit", "a string");
                return read_string(*it->second, where + ".unit");
            }
            return std::string{};
        }();
        const std::string comment = [&]() {
            if (const auto it = m.find("comment"); it != m.end())
            {
                reject_null(*it->second, where + ".comment", "comment", "a string");
                return read_string(*it->second, where + ".comment");
            }
            return std::string{};
        }();
        std::optional<std::uint32_t> spn{};
        if (const auto it = m.find("spn"); it != m.end())
        {
            reject_null(*it->second, where + ".spn", "spn", "an integer");
            spn = static_cast<std::uint32_t>(read_int(*it->second, where + ".spn", 0, Int128{0xFFFFFFFFULL}).to_u64());
        }

        // Resolve special values / indicator profile.
        std::vector<FittedSpecial> specials;
        std::string source;
        out_inherited_match = false;
        const bool has_own_specials = m.contains("special_values") || m.contains("not_available") || m.contains("error");
        out_inherits = !has_own_specials && !m.contains("indicators");

        if (has_own_specials)
        {
            if (m.contains("indicators"))
            {
                fail(where, "give either 'indicators' or the signal's own special values",
                     m.at("indicators")->location.line);
            }
            std::vector<std::pair<std::string, RawSpecialSpec>> own_vals;
            std::set<std::string> own_names;
            if (const auto it = m.find("special_values"); it != m.end())
            {
                reject_null(*it->second, where + ".special_values", "special_values", "a mapping of names to values");
                own_vals = parse_special_values_map(*it->second, where + ".special_values");
                for (const auto& [n, _] : own_vals)
                {
                    own_names.insert(n);
                }
            }
            constexpr Int128 kLow = -Int128::pow2(64u);
            constexpr Int128 kHigh = Int128::pow2(64u) - Int128{1};
            for (const char* key : {"not_available", "error"})
            {
                if (const auto it = m.find(key); it != m.end())
                {
                    reject_null(*it->second, where + "." + key, key, "an integer or [first, last]");
                    if (!own_names.insert(key).second)
                    {
                        fail(where, std::string("'") + key + "' is given twice", it->second->location.line);
                    }
                    own_vals.emplace_back(key, parse_one_special_spec(*it->second, where + "." + key, kLow, kHigh));
                }
            }
            source = "the signal's own";
            specials = fit_specials(where, own_vals, length, is_signed, source);
        }
        else
        {
            std::string prof_name;
            bool explicit_prof = false;
            if (const auto it = m.find("indicators"); it != m.end())
            {
                reject_null(*it->second, where + ".indicators", "indicators", "a profile name");
                prof_name = read_profile_name(*it->second, where + ".indicators", profiles);
                explicit_prof = true;
                source = "profile " + prof_name + " of the signal";
            }
            else
            {
                prof_name = inherited.first;
                source = "profile " + prof_name + " of " + inherited.second;
            }
            if (prof_name != "none")
            {
                const ProfileRule* rule = matching_rule(profiles.at(prof_name), length, is_signed);
                if (rule == nullptr)
                {
                    if (explicit_prof)
                    {
                        fail(where, "profile '" + prof_name + "' has no rule for a " + std::to_string(length) +
                                        "-bit " + (is_signed ? "signed" : "unsigned") + " signal",
                             m.at("indicators")->location.line);
                    }
                }
                else
                {
                    specials = fit_specials(where, rule->values, length, is_signed, source);
                    out_inherited_match = !explicit_prof;
                }
            }
        }

        const Int128 bit_low = is_signed ? -Int128::pow2(static_cast<unsigned>(length - 1u)) : Int128{0};
        const Int128 bit_high = is_signed ? (Int128::pow2(static_cast<unsigned>(length - 1u)) - Int128{1})
                                          : (Int128::pow2(length) - Int128{1});
        Int128 low = bit_low;
        Int128 high = bit_high;

        SignalDef sig;
        sig.name = sig_name;
        sig.layout.start_bit = start_bit;
        sig.layout.length = length;
        sig.layout.byte_order = byte_order;
        sig.layout.is_signed = is_signed;
        sig.layout.scale = scale.to_double();
        sig.layout.offset = offset.to_double();
        sig.unit = unit;
        sig.spn = spn;
        sig.comment = comment;

        if (const auto vit = m.find("values"); vit != m.end())
        {
            reject_null(*vit->second, where + ".values", "values", "a mapping of names to raw values");
            if (!vit->second->is_mapping() || vit->second->mapping_entries.empty())
            {
                fail(where + ".values", "expected a mapping of names to raw values", vit->second->location.line);
            }
            if (m.contains("signed") || m.contains("scale") || m.contains("offset") || m.contains("min") ||
                m.contains("max") || m.contains("unit"))
            {
                fail(where, "an enumerated signal ('values') is unsigned, without scale, offset, min, max, unit, or signed",
                     vit->second->location.line);
            }
            sig.kind = SignalKind::Enum;
            std::set<std::string> seen_enum_names;
            std::set<Int128> seen_raw;
            for (const YamlMapEntry& entry : vit->second->mapping_entries)
            {
                const std::string& ename = entry.key;
                if (ename.empty())
                {
                    fail(where + ".values", "expected a non-empty enumerator name", entry.key_location.line);
                }
                if (!seen_enum_names.insert(ename).second)
                {
                    fail(where + ".values", "duplicate enumerator name '" + ename + "'", entry.key_location.line);
                }
                const Int128 raw_val = read_int(*entry.value, where + ".values." + ename, 0, bit_high);
                if (!seen_raw.insert(raw_val).second)
                {
                    fail(where + ".values", "raw value " + int128_to_string(raw_val) + " appears twice",
                         entry.value->location.line);
                }
                for (const auto& sp : specials)
                {
                    if (sp.first <= raw_val && raw_val <= sp.last)
                    {
                        fail(where + ".values." + ename,
                             "raw value " + int128_to_string(raw_val) + " is the special value '" + sp.name + "'",
                             entry.value->location.line);
                    }
                }
                sig.enumerators.push_back(EnumeratorDef{ename, raw_val.to_u64()});
            }
            low = *seen_raw.begin();
            high = *seen_raw.rbegin();
        }
        else
        {
            sig.kind = SignalKind::Numeric;
            if (scale.is_positive())
            {
                if (const auto it = m.find("min"); it != m.end())
                {
                    reject_null(*it->second, where + ".min", "min", "a number");
                    const Rational bound = rational_div(rational_sub(read_number(*it->second, where + ".min"), offset), scale);
                    low = std::max(low, rational_ceil_clamped(bound, bit_low, bit_high));
                }
                if (const auto it = m.find("max"); it != m.end())
                {
                    reject_null(*it->second, where + ".max", "max", "a number");
                    const Rational bound = rational_div(rational_sub(read_number(*it->second, where + ".max"), offset), scale);
                    high = std::min(high, rational_floor_clamped(bound, bit_low, bit_high));
                }
            }
            else
            {
                if (const auto it = m.find("min"); it != m.end())
                {
                    reject_null(*it->second, where + ".min", "min", "a number");
                    const Rational bound = rational_div(rational_sub(read_number(*it->second, where + ".min"), offset), scale);
                    high = std::min(high, rational_floor_clamped(bound, bit_low, bit_high));
                }
                if (const auto it = m.find("max"); it != m.end())
                {
                    reject_null(*it->second, where + ".max", "max", "a number");
                    const Rational bound = rational_div(rational_sub(read_number(*it->second, where + ".max"), offset), scale);
                    low = std::max(low, rational_ceil_clamped(bound, bit_low, bit_high));
                }
            }
            if (low > high)
            {
                fail(where, "the valid range is empty (min, max, special values)", node.location.line);
            }
            narrow_without_specials(where, low, high, specials, source, length);
        }

        if (is_signed)
        {
            sig.layout.raw_min = static_cast<std::uint64_t>(low.to_i64());
            sig.layout.raw_max = static_cast<std::uint64_t>(high.to_i64());
        }
        else
        {
            sig.layout.raw_min = low.to_u64();
            sig.layout.raw_max = high.to_u64();
        }
        for (const auto& sp : specials)
        {
            if (is_signed)
            {
                sig.special_values.push_back(SpecialValueDef{
                    sp.name,
                    static_cast<std::uint64_t>(sp.first.to_i64()),
                    static_cast<std::uint64_t>(sp.last.to_i64()),
                    static_cast<std::uint64_t>(sp.send.to_i64()),
                });
            }
            else
            {
                sig.special_values.push_back(SpecialValueDef{
                    sp.name,
                    sp.first.to_u64(),
                    sp.last.to_u64(),
                    sp.send.to_u64(),
                });
            }
        }
        return sig;
    }

    MessageDef parse_message(const YamlNode& node, const std::string& raw_where,
                             const std::pair<std::string, std::string>& default_indicators,
                             const std::map<std::string, std::vector<ProfileRule>>& profiles,
                             const std::set<std::string>& defined_profiles,
                             bool& out_own_indicators,
                             std::vector<InheritingSig>& out_inheriting) const
    {
        const auto m = read_map_keys(
            node, raw_where, {"name"},
            {"can_id", "extended", "pgn", "proprietary_a", "proprietary_b", "sa", "da", "priority", "length",
             "fill", "indicators", "selector", "signals", "comment"});

        const std::string msg_name = read_non_empty_string(*m.at("name"), raw_where + ".name");
        const std::string where = raw_where + " (" + msg_name + ")";

        const bool has_can_id = m.contains("can_id");
        const bool has_j1939 = m.contains("pgn") || m.contains("proprietary_a") || m.contains("proprietary_b");
        if (has_can_id && has_j1939)
        {
            fail(where, "cannot specify both 'can_id' and J1939 keys ('pgn', 'proprietary_a', 'proprietary_b')",
                 node.location.line);
        }
        if (!has_can_id && !has_j1939)
        {
            fail(where, "give one of 'can_id', 'pgn', 'proprietary_a', or 'proprietary_b'", node.location.line);
        }

        MessageDef msg;
        msg.name = msg_name;
        if (const auto it = m.find("comment"); it != m.end())
        {
            reject_null(*it->second, where + ".comment", "comment", "a string");
            msg.comment = read_string(*it->second, where + ".comment");
        }

        if (has_can_id)
        {
            if (m.contains("sa"))
            {
                fail(where, "'sa' is only valid for J1939 messages, not 'can_id' messages",
                     m.at("sa")->location.line);
            }
            if (m.contains("da"))
            {
                fail(where, "'da' is only valid for J1939 messages, not 'can_id' messages",
                     m.at("da")->location.line);
            }
            msg.kind = MatchKind::Raw;
            if (const auto it = m.find("extended"); it != m.end())
            {
                reject_null(*it->second, where + ".extended", "extended", "true or false");
                msg.extended = read_bool(*it->second, where + ".extended");
            }
            const Int128 max_id = msg.extended ? Int128{0x1FFFFFFF} : Int128{0x7FF};
            msg.can_id = static_cast<std::uint32_t>(read_int(*m.at("can_id"), where + ".can_id", 0, max_id).to_u64());
            if (const auto it = m.find("length"); it != m.end())
            {
                reject_null(*it->second, where + ".length", "length", "an integer");
                msg.length = static_cast<std::uint32_t>(read_int(*it->second, where + ".length", 0, kMaxRawLength).to_u64());
            }
            else
            {
                msg.length = 8u;
            }
        }
        else
        {
            if (m.contains("extended"))
            {
                fail(where, "'extended' is only valid for 'can_id' messages, not J1939 messages",
                     m.at("extended")->location.line);
            }
            msg.kind = MatchKind::J1939;
            msg.pgn = parse_pgn(m, where);
            if (const auto it = m.find("sa"); it != m.end())
            {
                reject_null(*it->second, where + ".sa", "sa", "an integer from 0 to 255");
                msg.sa = static_cast<std::uint8_t>(read_int(*it->second, where + ".sa", 0, 0xFF).to_u64());
            }
            if (const auto it = m.find("da"); it != m.end())
            {
                reject_null(*it->second, where + ".da", "da", "an integer from 0 to 255");
                if (((msg.pgn >> 8u) & 0xFFu) >= 0xF0u)
                {
                    fail(where + ".da", "destination address filter is only valid for PDU1 PGNs (PF < 0xF0), not " +
                                            hex_pgn(msg.pgn),
                         it->second->location.line);
                }
                msg.da = static_cast<std::uint8_t>(read_int(*it->second, where + ".da", 0, 0xFF).to_u64());
            }
            if (const auto it = m.find("length"); it != m.end())
            {
                reject_null(*it->second, where + ".length", "length", "an integer");
                msg.length = static_cast<std::uint32_t>(read_int(*it->second, where + ".length", 0, kMaxJ1939Length).to_u64());
            }
            else
            {
                msg.length = 8u;
            }
        }

        if (const auto it = m.find("priority"); it != m.end())
        {
            reject_null(*it->second, where + ".priority", "priority", "an integer from 0 to 7");
            (void)read_int(*it->second, where + ".priority", 0, 7);
        }
        if (const auto it = m.find("fill"); it != m.end())
        {
            reject_null(*it->second, where + ".fill", "fill", "an integer or list of bytes");
            if (it->second->is_sequence())
            {
                for (const auto& b : it->second->sequence_items)
                {
                    (void)read_int(*b, where + ".fill", 0, 255);
                }
                if (it->second->sequence_items.size() != msg.length)
                {
                    fail(where + ".fill", "a list of " + std::to_string(msg.length) + " bytes, got " +
                                              std::to_string(it->second->sequence_items.size()));
                }
            }
            else
            {
                (void)read_int(*it->second, where + ".fill", 0, 255);
            }
        }

        out_own_indicators = m.contains("indicators");
        std::pair<std::string, std::string> indicators = default_indicators;
        if (out_own_indicators)
        {
            reject_null(*m.at("indicators"), where + ".indicators", "indicators", "a profile name");
            indicators = std::make_pair(read_profile_name(*m.at("indicators"), where + ".indicators", profiles),
                                        std::string("the message"));
        }

        const std::uint32_t msg_bits = msg.length * 8u;
        std::unordered_map<std::uint32_t, std::string> used_bits;
        const auto claim = [&](const std::string& owner, const std::vector<std::uint32_t>& positions) {
            for (const std::uint32_t p : positions)
            {
                const auto [it, inserted] = used_bits.emplace(p, owner);
                if (!inserted)
                {
                    fail(where, owner + " overlaps " + it->second + " (bit " + std::to_string(p) + ")");
                }
            }
        };

        if (const auto it = m.find("selector"); it != m.end())
        {
            reject_null(*it->second, where + ".selector", "selector", "a mapping with start_bit, length, value");
            const std::string sw = where + ".selector";
            const auto sm = read_map_keys(*it->second, sw, {"start_bit", "length", "value"}, {"byte_order"});
            std::uint32_t sel_start = 0;
            std::uint8_t sel_len = 1;
            ByteOrder sel_order = ByteOrder::LittleEndian;
            std::vector<std::uint32_t> sel_bits;
            parse_layout(sm, sw, msg_bits, sel_start, sel_len, sel_order, sel_bits);
            const Int128 max_val = Int128::pow2(sel_len) - Int128{1};
            const std::uint64_t sel_val = read_int(*sm.at("value"), sw + ".value", 0, max_val).to_u64();
            claim("the selector", sel_bits);

            SelectorDef sel;
            sel.layout.start_bit = sel_start;
            sel.layout.length = sel_len;
            sel.layout.byte_order = sel_order;
            sel.layout.is_signed = false;
            sel.layout.raw_min = 0;
            sel.layout.raw_max = j1939::codec::low_bits(sel_len);
            sel.value = sel_val;
            msg.selector = sel;
        }

        const std::size_t errors_before_signals = errors_.size();
        if (const auto it = m.find("signals"); it != m.end())
        {
            reject_null(*it->second, where + ".signals", "signals", "a list of signals");
            if (!it->second->is_sequence())
            {
                fail(where + ".signals", "expected a list", it->second->location.line);
            }
            std::unordered_set<std::string> seen_sigs;
            for (std::size_t sidx = 0; sidx < it->second->sequence_items.size(); ++sidx)
            {
                const YamlNode& sig_node = *it->second->sequence_items[sidx];
                std::vector<std::uint32_t> sig_bits;
                bool inherits = false;
                bool inherited_match = false;
                try
                {
                    SignalDef sig = parse_signal(
                        sig_node, where + ".signals[" + std::to_string(sidx) + "]",
                        indicators, profiles, msg_bits, sig_bits, inherits, inherited_match);
                    if (!seen_sigs.insert(sig.name).second)
                    {
                        add_error(where, "duplicate signal name '" + sig.name + "'", sig_node.location.line);
                    }
                    bool overlapped = false;
                    for (const std::uint32_t p : sig_bits)
                    {
                        const auto [bit_it, inserted] = used_bits.emplace(p, "signal '" + sig.name + "'");
                        if (!inserted && !overlapped)
                        {
                            add_error(where,
                                      "signal '" + sig.name + "' overlaps " + bit_it->second + " (bit " +
                                          std::to_string(p) + ")",
                                      sig_node.location.line);
                            overlapped = true;
                        }
                    }
                    if (inherits)
                    {
                        out_inheriting.push_back(
                            InheritingSig{sig.layout.length, sig.layout.is_signed, inherited_match});
                    }
                    msg.signals.push_back(std::move(sig));
                }
                catch (const SkipNodeError&)
                {
                }
                catch (const CodecYamlError& e)
                {
                    record_exception(e, sig_node.location.line);
                }
            }
        }

        if (out_own_indicators && errors_.size() == errors_before_signals)
        {
            try
            {
                check_profile_used(where, indicators.first, "message", out_inheriting, defined_profiles);
            }
            catch (const CodecYamlError& e)
            {
                record_exception(e, m.at("indicators")->location.line);
            }
        }
        return msg;
    }

    const YamlNode& root_;
    std::string filename_;
    mutable std::vector<ParseDiagnostic> errors_{};
};

} // namespace

ParseDocumentResult parse_codec_yaml_to_document(std::string_view yaml_text, std::string_view filename)
{
    const std::string fname = filename.empty() ? std::string("<yaml>") : std::string(filename);
    if (yaml_text.substr(0, 2) == "\xFF\xFE" || yaml_text.substr(0, 2) == "\xFE\xFF" ||
        yaml_text.find('\0') != std::string_view::npos)
    {
        const std::string msg = fname + ": file is not UTF-8 text (UTF-16 BOM or NUL byte)";
        return ParseDocumentResult{std::nullopt, msg, {ParseDiagnostic{msg, 0}}};
    }
    const YamlContractResult contract =
        detail::parse_yaml_contract(yaml_text, YamlContractOptions{YamlContractMode::Yaml});
    if (!contract.ok())
    {
        std::vector<ParseDiagnostic> diags;
        diags.reserve(contract.errors.size());
        for (const auto& err : contract.errors)
        {
            diags.push_back(ParseDiagnostic{format_contract_error(fname, err), err.location.line});
        }
        return ParseDocumentResult{std::nullopt, diags.front().message, std::move(diags)};
    }
    if (contract.empty || !contract.root)
    {
        const std::string msg = fname + ": expected a mapping with 'vehicle_sil_codec' and 'messages'";
        return ParseDocumentResult{std::nullopt, msg, {ParseDiagnostic{msg, 1}}};
    }
    CodecYamlParser parser(*contract.root, fname);
    try
    {
        DefinitionDocument parsed = parser.parse();
        if (!parser.errors().empty())
        {
            auto diags = parser.take_errors();
            std::string first = diags.front().message;
            return ParseDocumentResult{std::nullopt, std::move(first), std::move(diags)};
        }
        std::string validation_error;
        if (!can_codec::validate_document(parsed, validation_error))
        {
            const std::string msg = fname + ": " + validation_error;
            return ParseDocumentResult{std::nullopt, msg, {ParseDiagnostic{msg, 0}}};
        }
        return ParseDocumentResult{std::move(parsed), {}, {}};
    }
    catch (const SkipNodeError&)
    {
        auto diags = parser.take_errors();
        std::string first = diags.empty() ? (fname + ": invalid codec YAML") : diags.front().message;
        return ParseDocumentResult{std::nullopt, std::move(first), std::move(diags)};
    }
    catch (const CodecYamlError& e)
    {
        auto diags = parser.take_errors();
        diags.push_back(ParseDiagnostic{e.what(), e.line});
        std::string first = diags.front().message;
        return ParseDocumentResult{std::nullopt, std::move(first), std::move(diags)};
    }
}

} // namespace vehicle_sil::config
