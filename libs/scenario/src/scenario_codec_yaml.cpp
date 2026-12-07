// SPDX-License-Identifier: MIT
//
// Unified CAN/J1939 codec definition loader and Codec YAML -> can_codec::DefinitionDocument parser.
// Matches python/vehicle_sil_control/codec_yaml.py semantics using rapidyaml (zero SIL Kit).
#include "vehicle_sil/scenario/codec_loader.hpp"

#include "scenario_codec_yaml_math.hpp"
#include "scenario_param_constraints.hpp"
#include "vehicle_sil/config/detail/yaml_tree.hpp"

#include <algorithm>
#include <cctype>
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

namespace vehicle_sil::scenario {
namespace {

using namespace codec_yaml_detail;
using can_codec::DefinitionDocument;
using can_codec::EnumeratorDef;
using can_codec::MatchKind;
using can_codec::MessageDef;
using can_codec::ParseDocumentResult;
using can_codec::SelectorDef;
using can_codec::SignalDef;
using can_codec::SignalKind;
using can_codec::SpecialValueDef;
using config::detail::YamlDocument;
using config::detail::YamlSyntaxError;
using j1939::codec::ByteOrder;

constexpr std::uint32_t kMaxRawLength = 64u;
constexpr std::uint32_t kMaxJ1939Length = static_cast<std::uint32_t>(j1939::kMaxTransportLength);

// ---- YAML Parser --------------------------------------------------------------------------------

class CodecYamlParser
{
public:
    CodecYamlParser(const YamlDocument& doc, std::string filename)
      : doc_(doc), tree_(doc.tree()), filename_(std::move(filename))
    {
    }

    DefinitionDocument parse()
    {
        const ryml::id_type root = doc_.root();
        if (root == ryml::NONE || !tree_.is_map(root))
        {
            fail(filename_, "expected a mapping with 'messages'");
        }
        check_no_anchors(root);
        const auto top = read_map_keys(
            root, filename_, {"messages"},
            {"vehicle_sil_codec", "namespace", "indicators", "indicator_profiles", "fill"});

        if (const auto it = top.find("vehicle_sil_codec"); it != top.end())
        {
            (void)read_int(it->second, filename_ + ".vehicle_sil_codec", 1, 1);
        }

        if (const auto it = top.find("namespace"); it != top.end() && !is_null(it->second))
        {
            (void)read_non_empty_string(it->second, filename_ + ".namespace");
        }
        if (const auto it = top.find("fill"); it != top.end())
        {
            if (tree_.is_seq(it->second))
            {
                fail(filename_ + ".fill", "the default fill is one byte (a list of bytes belongs to a message)");
            }
            (void)read_int(it->second, filename_ + ".fill", 0, 255);
        }

        auto profiles = builtin_profiles();
        std::set<std::string> defined_profiles;
        if (const auto it = top.find("indicator_profiles"); it != top.end() && !is_null(it->second))
        {
            parse_profiles(it->second, filename_ + ".indicator_profiles", profiles, defined_profiles);
        }

        std::string default_profile = "none";
        if (const auto it = top.find("indicators"); it != top.end())
        {
            default_profile = read_profile_name(it->second, filename_ + ".indicators", profiles);
        }

        const ryml::id_type messages_node = top.at("messages");
        if (!tree_.is_seq(messages_node))
        {
            fail(filename_ + ".messages", "expected a list");
        }

        DefinitionDocument out;
        out.source_name = filename_;
        std::unordered_set<std::string> seen_names;
        std::vector<InheritingSig> file_inheriting;

        std::size_t idx = 0;
        for (auto m = tree_.first_child(messages_node); m != ryml::NONE; m = tree_.next_sibling(m), ++idx)
        {
            bool own_ind = false;
            std::vector<InheritingSig> msg_inheriting;
            MessageDef msg = parse_message(
                m, filename_ + ".messages[" + std::to_string(idx) + "]",
                {default_profile, "the file"}, profiles, defined_profiles, own_ind, msg_inheriting);
            if (!seen_names.insert(msg.name).second)
            {
                fail(filename_, "duplicate message name '" + msg.name + "'");
            }
            if (!own_ind)
            {
                file_inheriting.insert(file_inheriting.end(), msg_inheriting.begin(), msg_inheriting.end());
            }
            out.messages.push_back(std::move(msg));
        }

        check_profile_used(filename_, default_profile, "file", file_inheriting, defined_profiles);
        return out;
    }

private:
    bool is_scalar(ryml::id_type n) const { return tree_.has_val(n) && !tree_.is_container(n); }
    bool is_null(ryml::id_type n) const { return is_scalar(n) && tree_.val_is_null(n); }
    std::string val_str(ryml::id_type n) const { return config::detail::to_string(tree_.val(n)); }
    std::string key_str(ryml::id_type n) const { return config::detail::to_string(tree_.key(n)); }

    void check_no_anchors(ryml::id_type n) const
    {
        if (tree_.is_ref(n) || tree_.has_anchor(n) || (tree_.has_key(n) && tree_.key(n) == "<<"))
        {
            fail(filename_ + ":" + std::to_string(doc_.line(n)),
                 "YAML anchors/aliases (&, *, <<) are not supported in C++ codec YAML loader");
        }
        for (auto c = tree_.first_child(n); c != ryml::NONE; c = tree_.next_sibling(c))
        {
            check_no_anchors(c);
        }
    }

    std::map<std::string, ryml::id_type> read_map_keys(ryml::id_type node, const std::string& where,
                                                       const std::vector<std::string>& required,
                                                       const std::vector<std::string>& optional) const
    {
        if (!tree_.is_map(node))
        {
            fail(where, "expected a mapping");
        }
        std::set<std::string> allowed(required.begin(), required.end());
        allowed.insert(optional.begin(), optional.end());
        std::map<std::string, ryml::id_type> out;
        for (auto child = tree_.first_child(node); child != ryml::NONE; child = tree_.next_sibling(child))
        {
            const std::string k = key_str(child);
            if (!out.emplace(k, child).second)
            {
                fail(where, "line " + std::to_string(doc_.line(child)) + ": duplicate key '" + k + "'");
            }
            if (!allowed.contains(k))
            {
                fail(where, "unknown key '" + k + "'");
            }
        }
        for (const std::string& req : required)
        {
            if (!out.contains(req))
            {
                fail(where, "'" + req + "' is missing");
            }
        }
        return out;
    }

    std::string read_string(ryml::id_type node, const std::string& where) const
    {
        if (!is_scalar(node) || is_null(node))
        {
            fail(where, "expected a string");
        }
        const std::string text = val_str(node);
        if (!tree_.is_val_quoted(node))
        {
            bool b = false;
            Int128 iv = 0;
            if (parse_strict_bool(text, false, b) || parse_strict_int128(text, iv) ||
                reader::is_yaml12_non_string_literal(text))
            {
                fail(where, "expected a string, got '" + text + "'");
            }
        }
        return text;
    }

    std::string read_non_empty_string(ryml::id_type node, const std::string& where) const
    {
        const std::string s = read_string(node, where);
        if (s.empty())
        {
            fail(where, "expected a non-empty string");
        }
        return s;
    }

    bool read_bool(ryml::id_type node, const std::string& where) const
    {
        if (!is_scalar(node) || is_null(node))
        {
            fail(where, "expected true or false");
        }
        bool b = false;
        if (!parse_strict_bool(val_str(node), tree_.is_val_quoted(node), b))
        {
            fail(where, "expected true or false");
        }
        return b;
    }

    Int128 read_int(ryml::id_type node, const std::string& where, Int128 low, Int128 high) const
    {
        if (!is_scalar(node) || is_null(node) || tree_.is_val_quoted(node))
        {
            fail(where, "expected an integer");
        }
        Int128 val = 0;
        if (!parse_strict_int128(val_str(node), val))
        {
            fail(where, "expected an integer, got '" + val_str(node) + "'");
        }
        if (val < low || val > high)
        {
            fail(where, int128_to_string(val) + " is outside " + int128_to_string(low) + " .. " + int128_to_string(high));
        }
        return val;
    }

    Rational read_number(ryml::id_type node, const std::string& where) const
    {
        if (!is_scalar(node) || is_null(node))
        {
            fail(where, "expected a number");
        }
        const std::string text = val_str(node);
        bool b = false;
        if (parse_strict_bool(text, tree_.is_val_quoted(node), b))
        {
            fail(where, "expected a number, got '" + text + "'");
        }
        Rational r;
        if (!parse_decimal_rational(text, r))
        {
            fail(where, "expected a finite number, got '" + text + "'");
        }
        return r;
    }

    std::vector<std::pair<std::string, RawSpecialSpec>> parse_special_values_map(ryml::id_type node,
                                                                                 const std::string& where) const
    {
        if (!tree_.is_map(node))
        {
            fail(where, "expected a mapping of names to values");
        }
        constexpr Int128 kLow = -Int128::pow2(64u);
        constexpr Int128 kHigh = Int128::pow2(64u) - Int128{1};
        std::vector<std::pair<std::string, RawSpecialSpec>> out;
        std::set<std::string> seen;
        for (auto child = tree_.first_child(node); child != ryml::NONE; child = tree_.next_sibling(child))
        {
            const std::string name = key_str(child);
            if (!seen.insert(name).second)
            {
                fail(where, "duplicate special value '" + name + "'");
            }
            if (!is_special_name(name))
            {
                fail(where, "'" + name + "' is not a special value name (lowercase letters, digits, _)");
            }
            out.emplace_back(name, parse_one_special_spec(child, where + "." + name, kLow, kHigh));
        }
        return out;
    }

    RawSpecialSpec parse_one_special_spec(ryml::id_type node, const std::string& where, Int128 low, Int128 high) const
    {
        RawSpecialSpec spec;
        ryml::id_type val_node = node;
        if (tree_.is_map(node))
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
                spec.send = read_int(it->second, where + ".send", low, high);
            }
            val_node = has_value ? m.at("value") : m.at("range");
        }
        if (tree_.is_seq(val_node))
        {
            std::vector<ryml::id_type> elems;
            for (auto c = tree_.first_child(val_node); c != ryml::NONE; c = tree_.next_sibling(c))
            {
                elems.push_back(c);
            }
            if (elems.size() != 2)
            {
                fail(where, "expected a value or [first, last]");
            }
            spec.first = read_int(elems[0], where, low, high);
            spec.last = read_int(elems[1], where, low, high);
        }
        else
        {
            spec.first = spec.last = read_int(val_node, where, low, high);
        }
        return spec;
    }

    ProfileRule parse_rule(ryml::id_type node, const std::string& where) const
    {
        const auto m = read_map_keys(node, where, {"values"}, {"when"});
        ProfileRule rule;
        if (const auto it = m.find("when"); it != m.end() && !is_null(it->second))
        {
            const auto when = read_map_keys(it->second, where + ".when", {}, {"length", "signed"});
            if (const auto lit = when.find("length"); lit != when.end())
            {
                std::set<std::uint8_t> lens;
                if (tree_.is_seq(lit->second))
                {
                    for (auto c = tree_.first_child(lit->second); c != ryml::NONE; c = tree_.next_sibling(c))
                    {
                        lens.insert(static_cast<std::uint8_t>(read_int(c, where + ".when.length", 1, 64).to_u64()));
                    }
                    if (lens.empty())
                    {
                        fail(where + ".when.length", "give at least one length");
                    }
                }
                else
                {
                    lens.insert(static_cast<std::uint8_t>(read_int(lit->second, where + ".when.length", 1, 64).to_u64()));
                }
                rule.lengths = std::move(lens);
            }
            if (const auto sit = when.find("signed"); sit != when.end())
            {
                rule.is_signed = read_bool(sit->second, where + ".when.signed");
            }
        }
        const ryml::id_type vnode = m.at("values");
        if (!is_null(vnode))
        {
            rule.values = parse_special_values_map(vnode, where + ".values");
        }
        return rule;
    }

    void parse_profiles(ryml::id_type node, const std::string& where,
                        std::map<std::string, std::vector<ProfileRule>>& profiles,
                        std::set<std::string>& defined) const
    {
        if (!tree_.is_map(node))
        {
            fail(where, "expected a mapping of names to profiles");
        }
        std::set<std::string> seen;
        for (auto child = tree_.first_child(node); child != ryml::NONE; child = tree_.next_sibling(child))
        {
            const std::string name = key_str(child);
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
            if (tree_.is_seq(child))
            {
                std::size_t i = 0;
                for (auto r = tree_.first_child(child); r != ryml::NONE; r = tree_.next_sibling(r), ++i)
                {
                    rules.push_back(parse_rule(r, pw + "[" + std::to_string(i) + "]"));
                }
            }
            else
            {
                rules.push_back(parse_rule(child, pw));
            }
            profiles[name] = std::move(rules);
            defined.insert(name);
        }
    }

    std::string read_profile_name(ryml::id_type node, const std::string& where,
                                  const std::map<std::string, std::vector<ProfileRule>>& profiles) const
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
            fail(where, "unknown profile '" + name + "' (known: " + known + ")");
        }
        return name;
    }

    void parse_layout(const std::map<std::string, ryml::id_type>& m, const std::string& where,
                      std::uint32_t message_bits, std::uint32_t& start_bit, std::uint8_t& length,
                      ByteOrder& byte_order, std::vector<std::uint32_t>& bits) const
    {
        if (message_bits == 0)
        {
            fail(where, "does not fit in a 0-byte message");
        }
        start_bit = static_cast<std::uint32_t>(read_int(m.at("start_bit"), where + ".start_bit", 0, message_bits - 1).to_u64());
        length = static_cast<std::uint8_t>(read_int(m.at("length"), where + ".length", 1, 64).to_u64());
        byte_order = ByteOrder::LittleEndian;
        if (const auto it = m.find("byte_order"); it != m.end())
        {
            const std::string order = read_string(it->second, where + ".byte_order");
            if (order == "big")
            {
                byte_order = ByteOrder::BigEndian;
            }
            else if (order != "little")
            {
                fail(where + ".byte_order", "expected 'little' or 'big'");
            }
        }
        bits = bit_positions(start_bit, length, byte_order == ByteOrder::BigEndian);
        const std::uint32_t max_bit = *std::max_element(bits.begin(), bits.end());
        if (max_bit >= message_bits)
        {
            fail(where, "does not fit in the message (" + std::to_string(message_bits / 8u) + " bytes)");
        }
    }

    std::uint32_t parse_pgn(const std::map<std::string, ryml::id_type>& m, const std::string& where) const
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
            const auto pgn = static_cast<std::uint32_t>(read_int(m.at("pgn"), where + ".pgn", 0, 0x3FFFF).to_u64());
            if (((pgn >> 8u) & 0xFFu) < 0xF0u && (pgn & 0xFFu) != 0u)
            {
                fail(where + ".pgn", hex_raw(pgn, 18) + " is a PDU1 group: its low byte must be 0");
            }
            return pgn;
        }
        const ryml::id_type node = m.at(kind);
        if (kind == "proprietary_a")
        {
            std::uint32_t page = 0;
            if (!is_null(node))
            {
                const auto pm = read_map_keys(node, where + ".proprietary_a", {}, {"data_page"});
                if (const auto it = pm.find("data_page"); it != pm.end())
                {
                    page = static_cast<std::uint32_t>(read_int(it->second, where + ".proprietary_a.data_page", 0, 1).to_u64());
                }
            }
            return (page << 16u) | 0xEF00u;
        }
        // proprietary_b
        std::uint32_t ext = 0;
        std::uint32_t page = 0;
        if (tree_.is_map(node))
        {
            const auto pm = read_map_keys(node, where + ".proprietary_b", {"group_extension"}, {"data_page"});
            ext = static_cast<std::uint32_t>(
                read_int(pm.at("group_extension"), where + ".proprietary_b.group_extension", 0, 255).to_u64());
            if (const auto it = pm.find("data_page"); it != pm.end())
            {
                page = static_cast<std::uint32_t>(read_int(it->second, where + ".proprietary_b.data_page", 0, 1).to_u64());
            }
        }
        else
        {
            ext = static_cast<std::uint32_t>(read_int(node, where + ".proprietary_b", 0, 255).to_u64());
        }
        return (page << 16u) | 0xFF00u | ext;
    }

    SignalDef parse_signal(ryml::id_type node, const std::string& raw_where,
                           const std::pair<std::string, std::string>& inherited,
                           const std::map<std::string, std::vector<ProfileRule>>& profiles,
                           std::uint32_t message_bits, std::vector<std::uint32_t>& out_bits,
                           bool& out_inherits, bool& out_inherited_match) const
    {
        const auto m = read_map_keys(
            node, raw_where, {"name", "start_bit", "length"},
            {"byte_order", "signed", "scale", "offset", "min", "max", "raw_min", "raw_max", "unit", "indicators",
             "special_values", "not_available", "error", "spn", "values", "comment"});

        const std::string sig_name = read_non_empty_string(m.at("name"), raw_where + ".name");
        const std::string where = raw_where + " (" + sig_name + ")";

        std::uint32_t start_bit = 0;
        std::uint8_t length = 1;
        ByteOrder byte_order = ByteOrder::LittleEndian;
        parse_layout(m, where, message_bits, start_bit, length, byte_order, out_bits);

        const bool is_signed = m.contains("signed") ? read_bool(m.at("signed"), where + ".signed") : false;
        const Rational scale = m.contains("scale") ? read_number(m.at("scale"), where + ".scale") : Rational::from_int(1);
        const Rational offset = m.contains("offset") ? read_number(m.at("offset"), where + ".offset") : Rational::from_int(0);
        if (scale.is_zero())
        {
            fail(where + ".scale", "must not be 0");
        }
        const std::string unit = m.contains("unit") ? read_string(m.at("unit"), where + ".unit") : std::string{};
        const std::string comment = m.contains("comment") ? read_string(m.at("comment"), where + ".comment") : std::string{};
        std::optional<std::uint32_t> spn{};
        if (const auto it = m.find("spn"); it != m.end() && !is_null(it->second))
        {
            spn = static_cast<std::uint32_t>(read_int(it->second, where + ".spn", 0, Int128{0xFFFFFFFFULL}).to_u64());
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
                fail(where, "give either 'indicators' or the signal's own special values");
            }
            std::vector<std::pair<std::string, RawSpecialSpec>> own_vals;
            std::set<std::string> own_names;
            if (const auto it = m.find("special_values"); it != m.end() && !is_null(it->second))
            {
                own_vals = parse_special_values_map(it->second, where + ".special_values");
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
                    if (!own_names.insert(key).second)
                    {
                        fail(where, std::string("'") + key + "' is given twice");
                    }
                    own_vals.emplace_back(key, parse_one_special_spec(it->second, where + "." + key, kLow, kHigh));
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
                prof_name = read_profile_name(it->second, where + ".indicators", profiles);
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
                                        "-bit " + (is_signed ? "signed" : "unsigned") + " signal");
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
            if (!tree_.is_map(vit->second) || !tree_.has_children(vit->second))
            {
                fail(where + ".values", "expected a mapping of names to raw values");
            }
            if (is_signed || m.contains("scale") || m.contains("offset") || m.contains("min") || m.contains("max") ||
                m.contains("raw_min") || m.contains("raw_max") || m.contains("unit"))
            {
                fail(where, "an enumerated signal ('values') is unsigned, without scale, offset, min, max, raw_min, raw_max or unit");
            }
            sig.kind = SignalKind::Enum;
            std::set<std::string> seen_enum_names;
            std::set<Int128> seen_raw;
            for (auto child = tree_.first_child(vit->second); child != ryml::NONE; child = tree_.next_sibling(child))
            {
                const std::string ename = key_str(child);
                if (ename.empty())
                {
                    fail(where + ".values", "expected a non-empty enumerator name");
                }
                if (!seen_enum_names.insert(ename).second)
                {
                    fail(where + ".values", "duplicate enumerator name '" + ename + "'");
                }
                const Int128 raw_val = read_int(child, where + ".values." + ename, 0, bit_high);
                if (!seen_raw.insert(raw_val).second)
                {
                    fail(where + ".values", "raw value " + int128_to_string(raw_val) + " appears twice");
                }
                for (const auto& sp : specials)
                {
                    if (sp.first <= raw_val && raw_val <= sp.last)
                    {
                        fail(where + ".values." + ename,
                             "raw value " + int128_to_string(raw_val) + " is the special value '" + sp.name + "'");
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
                    const Rational bound = rational_div(rational_sub(read_number(it->second, where + ".min"), offset), scale);
                    low = std::max(low, rational_ceil_clamped(bound, bit_low, bit_high));
                }
                if (const auto it = m.find("max"); it != m.end())
                {
                    const Rational bound = rational_div(rational_sub(read_number(it->second, where + ".max"), offset), scale);
                    high = std::min(high, rational_floor_clamped(bound, bit_low, bit_high));
                }
            }
            else
            {
                if (const auto it = m.find("min"); it != m.end())
                {
                    const Rational bound = rational_div(rational_sub(read_number(it->second, where + ".min"), offset), scale);
                    high = std::min(high, rational_floor_clamped(bound, bit_low, bit_high));
                }
                if (const auto it = m.find("max"); it != m.end())
                {
                    const Rational bound = rational_div(rational_sub(read_number(it->second, where + ".max"), offset), scale);
                    low = std::max(low, rational_ceil_clamped(bound, bit_low, bit_high));
                }
            }
            if (const auto it = m.find("raw_min"); it != m.end())
            {
                constexpr Int128 kRawLow = -Int128::pow2(64u);
                constexpr Int128 kRawHigh = Int128::pow2(64u) - Int128{1};
                const Int128 rmin = fit_raw_value(where + ".raw_min",
                                                  read_int(it->second, where + ".raw_min", kRawLow, kRawHigh),
                                                  length, is_signed);
                low = std::max(low, rmin);
            }
            if (const auto it = m.find("raw_max"); it != m.end())
            {
                constexpr Int128 kRawLow = -Int128::pow2(64u);
                constexpr Int128 kRawHigh = Int128::pow2(64u) - Int128{1};
                const Int128 rmax = fit_raw_value(where + ".raw_max",
                                                  read_int(it->second, where + ".raw_max", kRawLow, kRawHigh),
                                                  length, is_signed);
                high = std::min(high, rmax);
            }
            if (low > high)
            {
                fail(where, "the valid range is empty (min, max, raw_min, raw_max, special values)");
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

    MessageDef parse_message(ryml::id_type node, const std::string& raw_where,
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

        const std::string msg_name = read_non_empty_string(m.at("name"), raw_where + ".name");
        const std::string where = raw_where + " (" + msg_name + ")";

        const bool has_can_id = m.contains("can_id");
        const bool has_j1939 = m.contains("pgn") || m.contains("proprietary_a") || m.contains("proprietary_b");
        if (has_can_id && has_j1939)
        {
            fail(where, "cannot specify both 'can_id' and J1939 keys ('pgn', 'proprietary_a', 'proprietary_b')");
        }
        if (!has_can_id && !has_j1939)
        {
            fail(where, "give one of 'can_id', 'pgn', 'proprietary_a', or 'proprietary_b'");
        }

        MessageDef msg;
        msg.name = msg_name;
        if (const auto it = m.find("comment"); it != m.end() && !is_null(it->second))
        {
            msg.comment = read_string(it->second, where + ".comment");
        }

        if (has_can_id)
        {
            if (m.contains("sa"))
            {
                fail(where, "'sa' is only valid for J1939 messages, not 'can_id' messages");
            }
            if (m.contains("da"))
            {
                fail(where, "'da' is only valid for J1939 messages, not 'can_id' messages");
            }
            msg.kind = MatchKind::Raw;
            msg.extended = m.contains("extended") ? read_bool(m.at("extended"), where + ".extended") : false;
            const Int128 max_id = msg.extended ? Int128{0x1FFFFFFF} : Int128{0x7FF};
            msg.can_id = static_cast<std::uint32_t>(read_int(m.at("can_id"), where + ".can_id", 0, max_id).to_u64());
            msg.length = m.contains("length")
                             ? static_cast<std::uint32_t>(read_int(m.at("length"), where + ".length", 0, kMaxRawLength).to_u64())
                             : 8u;
        }
        else
        {
            if (m.contains("extended"))
            {
                fail(where, "'extended' is only valid for 'can_id' messages, not J1939 messages");
            }
            msg.kind = MatchKind::J1939;
            msg.pgn = parse_pgn(m, where);
            if (const auto it = m.find("sa"); it != m.end() && !is_null(it->second))
            {
                msg.sa = static_cast<std::uint8_t>(read_int(it->second, where + ".sa", 0, 0xFF).to_u64());
            }
            if (const auto it = m.find("da"); it != m.end() && !is_null(it->second))
            {
                if (((msg.pgn >> 8u) & 0xFFu) >= 0xF0u)
                {
                    fail(where + ".da", "destination address filter is only valid for PDU1 PGNs (PF < 0xF0), not " +
                                            hex_raw(msg.pgn, 18));
                }
                msg.da = static_cast<std::uint8_t>(read_int(it->second, where + ".da", 0, 0xFF).to_u64());
            }
            msg.length = m.contains("length")
                             ? static_cast<std::uint32_t>(read_int(m.at("length"), where + ".length", 0, kMaxJ1939Length).to_u64())
                             : 8u;
        }

        if (const auto it = m.find("priority"); it != m.end())
        {
            (void)read_int(it->second, where + ".priority", 0, 7);
        }
        if (const auto it = m.find("fill"); it != m.end())
        {
            if (tree_.is_seq(it->second))
            {
                std::size_t count = 0;
                for (auto b = tree_.first_child(it->second); b != ryml::NONE; b = tree_.next_sibling(b), ++count)
                {
                    (void)read_int(b, where + ".fill", 0, 255);
                }
                if (count != msg.length)
                {
                    fail(where + ".fill", "a list of " + std::to_string(msg.length) + " bytes, got " +
                                              std::to_string(count));
                }
            }
            else
            {
                (void)read_int(it->second, where + ".fill", 0, 255);
            }
        }

        out_own_indicators = m.contains("indicators");
        const std::pair<std::string, std::string> indicators =
            out_own_indicators ? std::make_pair(read_profile_name(m.at("indicators"), where + ".indicators", profiles),
                                                std::string("the message"))
                               : default_indicators;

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

        if (const auto it = m.find("selector"); it != m.end() && !is_null(it->second))
        {
            const std::string sw = where + ".selector";
            const auto sm = read_map_keys(it->second, sw, {"start_bit", "length", "value"}, {"byte_order"});
            std::uint32_t sel_start = 0;
            std::uint8_t sel_len = 1;
            ByteOrder sel_order = ByteOrder::LittleEndian;
            std::vector<std::uint32_t> sel_bits;
            parse_layout(sm, sw, msg_bits, sel_start, sel_len, sel_order, sel_bits);
            const Int128 max_val = Int128::pow2(sel_len) - Int128{1};
            const std::uint64_t sel_val = read_int(sm.at("value"), sw + ".value", 0, max_val).to_u64();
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

        if (const auto it = m.find("signals"); it != m.end() && !is_null(it->second))
        {
            if (!tree_.is_seq(it->second))
            {
                fail(where + ".signals", "expected a list");
            }
            std::unordered_set<std::string> seen_sigs;
            std::size_t sidx = 0;
            for (auto s = tree_.first_child(it->second); s != ryml::NONE; s = tree_.next_sibling(s), ++sidx)
            {
                std::vector<std::uint32_t> sig_bits;
                bool inherits = false;
                bool inherited_match = false;
                SignalDef sig = parse_signal(
                    s, where + ".signals[" + std::to_string(sidx) + "]",
                    indicators, profiles, msg_bits, sig_bits, inherits, inherited_match);
                if (!seen_sigs.insert(sig.name).second)
                {
                    fail(where, "duplicate signal name '" + sig.name + "'");
                }
                claim("signal '" + sig.name + "'", sig_bits);
                if (inherits)
                {
                    out_inheriting.push_back(InheritingSig{sig.layout.length, sig.layout.is_signed, inherited_match});
                }
                msg.signals.push_back(std::move(sig));
            }
        }

        if (out_own_indicators)
        {
            check_profile_used(where, indicators.first, "message", out_inheriting, defined_profiles);
        }
        return msg;
    }

    const YamlDocument& doc_;
    const ryml::Tree& tree_;
    std::string filename_;
};

} // namespace

ParseDocumentResult parse_codec_yaml_to_document(std::string_view yaml_text, std::string_view filename)
{
    const std::string fname = filename.empty() ? std::string("<yaml>") : std::string(filename);
    if (yaml_text.substr(0, 2) == "\xFF\xFE" || yaml_text.substr(0, 2) == "\xFE\xFF" ||
        yaml_text.find('\0') != std::string_view::npos)
    {
        return ParseDocumentResult{std::nullopt, fname + ": file is not UTF-8 text (UTF-16 BOM or NUL byte)"};
    }
    try
    {
        YamlDocument doc(yaml_text);
        if (doc.empty())
        {
            return ParseDocumentResult{std::nullopt, fname + ": expected a mapping with 'messages'"};
        }
        if (doc.second_document() != ryml::NONE)
        {
            return ParseDocumentResult{std::nullopt, fname + ": multiple YAML documents are not supported"};
        }
        DefinitionDocument parsed = CodecYamlParser(doc, fname).parse();
        std::string validation_error;
        if (!can_codec::validate_document(parsed, validation_error))
        {
            return ParseDocumentResult{std::nullopt, fname + ": " + validation_error};
        }
        return ParseDocumentResult{std::move(parsed), {}};
    }
    catch (const YamlSyntaxError& e)
    {
        return ParseDocumentResult{std::nullopt,
                                   fname + ":" + std::to_string(e.line()) + ": YAML syntax error: " + e.message()};
    }
    catch (const CodecYamlError& e)
    {
        return ParseDocumentResult{std::nullopt, e.what()};
    }
}

} // namespace vehicle_sil::scenario
