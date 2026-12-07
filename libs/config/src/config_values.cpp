// SPDX-License-Identifier: MIT
//
// Primitive scalar readers, typed params reading, and CAN fault rule reading on resolved YAML 1.2
// Core (or JSON) nodes.
#include "config_reader.hpp"

#include "vehicle_sil/config/detail/yaml_contract_config.hpp"

#include <algorithm>
#include <array>
#include <charconv>
#include <cstdint>
#include <cstdio>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

namespace vehicle_sil::config::detail {

YamlContractMode resolve_contract_mode(std::string_view text, ConfigInputFormat format) noexcept
{
    if (format == ConfigInputFormat::Yaml)
    {
        return YamlContractMode::Yaml;
    }
    if (format == ConfigInputFormat::Json)
    {
        return YamlContractMode::Json;
    }
    if (text.substr(0, 3) == "\xEF\xBB\xBF")
    {
        text.remove_prefix(3);
    }
    const auto first = text.find_first_not_of(" \t\r\n");
    return first != std::string_view::npos && text[first] == '{' ? YamlContractMode::Json : YamlContractMode::Yaml;
}

bool is_fatal_contract_error(const YamlContractError& err) noexcept
{
    return err.code == "yaml-syntax" || err.code == "yaml-version" || err.code == "yaml-limit";
}

std::string shown_yaml_value(const YamlNode& node)
{
    switch (node.kind)
    {
    case YamlNodeKind::Null:
        return node.raw.empty() ? "empty" : "'" + node.raw + "'";
    case YamlNodeKind::Bool:
        return "'" + (node.raw.empty() ? std::string(node.bool_value ? "true" : "false") : node.raw) + "'";
    case YamlNodeKind::Int:
        return "'" + (node.raw.empty() ? node.int_value.canonical_decimal : node.raw) + "'";
    case YamlNodeKind::Real:
        return "'" + node.raw + "'";
    case YamlNodeKind::String:
        return node.is_quoted() || node.is_block_scalar() ? "the text \"" + node.string_value + "\""
                                                          : "'" + node.string_value + "'";
    case YamlNodeKind::Sequence:
        return "a list";
    case YamlNodeKind::Mapping:
        return "a mapping";
    }
    return "empty";
}

std::string canonical_real_text(const YamlNode& node)
{
    // Keep exact raw decimal when already in standard decimal form (e.g. "0.5", "-2.5", "1e3");
    // normalize YAML-only spellings like ".5", "+1.5", "1." so downstream text consumers and
    // scenario substitutions always see a canonical decimal representation.
    const std::string_view raw = node.raw;
    const bool standard = !raw.empty() && raw.front() != '+' && raw.front() != '.' && raw.back() != '.' &&
                          !(raw.size() >= 2 && raw[0] == '-' && raw[1] == '.');
    if (standard)
    {
        return std::string(raw);
    }
    std::array<char, 64> buf{};
    const auto [ptr, ec] = std::to_chars(buf.data(), buf.data() + buf.size(), node.real_value);
    if (ec == std::errc{})
    {
        return std::string(buf.data(), ptr);
    }
    return std::string(raw);
}

bool param_value_from_yaml(const YamlNode& node, std::string name, ParamSource source, std::size_t line,
                           bool forbid_param_refs, ParamValue& out, std::string& error_code,
                           std::string& error_message, std::string_view label_prefix)
{
    const std::string prefix(label_prefix);
    if (node.is_null() || node.is_sequence() || node.is_mapping())
    {
        error_code = "value";
        error_message =
            prefix + name + " must be one value (a number, true or false, or a text), not " + shown_yaml_value(node);
        return false;
    }
    ParamValue param;
    param.name = std::move(name);
    param.source = source;
    param.line = line;
    switch (node.kind)
    {
    case YamlNodeKind::Bool:
        param.kind = ParamValueKind::Bool;
        param.bool_value = node.bool_value;
        param.text = node.bool_value ? "true" : "false";
        param.quoted = false;
        break;
    case YamlNodeKind::Int:
        if (!node.int_value.fits_64bit())
        {
            error_code = "yaml-number-range";
            error_message = prefix + param.name + " integer '" + node.int_value.canonical_decimal +
                            "' is outside the 64-bit integer range";
            return false;
        }
        param.kind = ParamValueKind::Int;
        if (node.int_value.fits_int64())
        {
            param.int_value = *node.int_value.i64;
            param.int_is_unsigned = false;
        }
        else
        {
            param.uint_value = *node.int_value.u64;
            param.int_is_unsigned = true;
        }
        param.text = node.int_value.canonical_decimal;
        param.quoted = false;
        break;
    case YamlNodeKind::Real:
        param.kind = ParamValueKind::Real;
        param.real_value = node.real_value;
        param.text = canonical_real_text(node);
        param.quoted = false;
        break;
    case YamlNodeKind::String:
        param.kind = ParamValueKind::String;
        param.text = node.string_value;
        param.quoted = node.is_quoted() || node.is_block_scalar();
        if (forbid_param_refs && param.text.find("${") != std::string::npos)
        {
            error_code = "value";
            error_message = prefix + param.name + " is " + shown_yaml_value(node) +
                            ", but a parameter's value cannot use another parameter (${...}): write the value out";
            return false;
        }
        break;
    case YamlNodeKind::Null:
    case YamlNodeKind::Sequence:
    case YamlNodeKind::Mapping:
        return false;
    }
    out = std::move(param);
    return true;
}

std::vector<CanFaultConfig> read_faults_from_yaml(
    const YamlNode& node, const std::string& prefix,
    const std::function<bool(const YamlNode&)>& has_contract_error,
    const std::function<void(std::string, const YamlNode*, const YamlMapEntry*, std::size_t, std::string)>& emit_error)
{
    static const std::vector<std::string> kFaultKeys = {
        "network", "participant", "controller", "direction", "from_ms", "until_ms"};
    std::vector<CanFaultConfig> out;
    if (!node.is_sequence())
    {
        emit_error("value", &node, nullptr, node.location.line,
                   prefix + "faults must be a list of CAN fault rules ([{ network: CAN1, participant: Engine, "
                            "direction: both, from_ms: 100, until_ms: 500 }]), not " +
                       shown_yaml_value(node));
        return out;
    }
    const auto read_non_empty_string = [&](const YamlNode& child, const std::string& at, const std::string& key,
                                           std::string& value) -> bool {
        if (has_contract_error && has_contract_error(child))
        {
            return false;
        }
        if (!child.is_string() || child.string_value.empty())
        {
            emit_error("value", &child, nullptr, child.location.line,
                       at + ": " + key + " must be a non-empty string, not " + shown_yaml_value(child));
            return false;
        }
        const std::string& text = child.string_value;
        const auto control = std::find_if(text.begin(), text.end(), [](char c) {
            return static_cast<unsigned char>(c) < 0x20 || c == 0x7F;
        });
        if (control != text.end() || !vehicle_sil::detail::is_utf8(text))
        {
            emit_error("value", &child, nullptr, child.location.line,
                       at + ": " + key + " must be UTF-8 text on one line without control characters");
            return false;
        }
        value = text;
        return true;
    };
    for (std::size_t index = 0; index < node.sequence_items.size(); ++index)
    {
        const YamlNode& item = *node.sequence_items[index];
        const std::string at = prefix + "faults[" + std::to_string(index) + "]";
        if (!item.is_mapping())
        {
            emit_error("value", &item, nullptr, item.location.line,
                       at + " must be a mapping with network, participant, direction, from_ms and until_ms, not " +
                           shown_yaml_value(item));
            continue;
        }
        CanFaultConfig entry;
        entry.line = item.location.line;
        bool ok = true;
        bool hasNetwork = false;
        bool hasParticipant = false;
        bool hasDirection = false;
        bool hasFrom = false;
        bool hasUntil = false;
        std::set<std::string> seen;
        for (const YamlMapEntry& childEntry : item.mapping_entries)
        {
            const std::string& key = childEntry.key;
            if (!seen.insert(key).second)
            {
                ok = false;
                continue; // yaml-duplicate-key already emitted
            }
            const YamlNode& child = *childEntry.value;
            if (key == "network")
            {
                hasNetwork = true;
                ok = read_non_empty_string(child, at, key, entry.network) && ok;
            }
            else if (key == "participant")
            {
                hasParticipant = true;
                ok = read_non_empty_string(child, at, key, entry.participant) && ok;
            }
            else if (key == "controller")
            {
                std::string controller;
                if (read_non_empty_string(child, at, key, controller))
                {
                    entry.controller = std::move(controller);
                }
                else
                {
                    ok = false;
                }
            }
            else if (key == "direction")
            {
                hasDirection = true;
                if (has_contract_error && has_contract_error(child))
                {
                    ok = false;
                    continue;
                }
                const std::optional<CanFaultDirection> dir =
                    child.is_string() ? can_fault_direction_named(child.string_value) : std::nullopt;
                if (dir)
                {
                    entry.direction = *dir;
                }
                else
                {
                    emit_error("value", &child, nullptr, child.location.line,
                               at + ": direction must be tx, rx or both, not " + shown_yaml_value(child));
                    ok = false;
                }
            }
            else if (key == "from_ms" || key == "until_ms")
            {
                const bool isFrom = key == "from_ms";
                if (isFrom)
                {
                    hasFrom = true;
                }
                else
                {
                    hasUntil = true;
                }
                if (has_contract_error && has_contract_error(child))
                {
                    ok = false;
                    continue;
                }
                const std::int64_t min = isFrom ? 0 : 1;
                const std::optional<std::int64_t> value = child.as_int64();
                if (!value || *value < min || *value > kMaxMillis)
                {
                    emit_error("value", &child, nullptr, child.location.line,
                               at + ": " + key + " must be an integer from " + std::to_string(min) + " to " +
                                   std::to_string(kMaxMillis) + ", not " + shown_yaml_value(child));
                    ok = false;
                }
                else if (isFrom)
                {
                    entry.from_ms = *value;
                }
                else
                {
                    entry.until_ms = *value;
                }
            }
            else
            {
                const std::string guess = closest(key, kFaultKeys);
                emit_error("unknown-key", nullptr, &childEntry, childEntry.key_location.line,
                           at + ": unknown key '" + key + "': " +
                               (guess.empty() ? "remove it, or use one of the keys here (" + join(kFaultKeys) + ")"
                                              : "did you mean '" + guess + "'? (the keys here: " + join(kFaultKeys) + ")"));
                ok = false;
            }
        }
        if (!hasNetwork)
        {
            emit_error("missing-key", nullptr, nullptr, entry.line, at + " has no network: add network: <CAN network name>");
            ok = false;
        }
        if (!hasParticipant)
        {
            emit_error("missing-key", nullptr, nullptr, entry.line,
                       at + " has no participant: add participant: <participant name>");
            ok = false;
        }
        if (!hasDirection)
        {
            emit_error("missing-key", nullptr, nullptr, entry.line, at + " has no direction: add direction: tx, rx or both");
            ok = false;
        }
        if (!hasFrom)
        {
            emit_error("missing-key", nullptr, nullptr, entry.line, at + " has no from_ms: add from_ms: <start time in ms>");
            ok = false;
        }
        if (!hasUntil)
        {
            emit_error("missing-key", nullptr, nullptr, entry.line, at + " has no until_ms: add until_ms: <end time in ms>");
            ok = false;
        }
        if (ok)
        {
            out.push_back(std::move(entry));
        }
    }
    return out;
}

} // namespace vehicle_sil::config::detail

namespace vehicle_sil::config::reader {

std::optional<std::int64_t> Reader::millis(const detail::YamlNode& node, const std::string& prefix,
                                           const std::string& key, const std::string& meaning,
                                           const std::string& participant)
{
    if (has_contract_error_at(node))
    {
        return std::nullopt;
    }
    if (!node.is_int())
    {
        error_at("value", node,
                 prefix + key + " must be a whole number (" + meaning + "), not " + shown_value(node) +
                     (node.is_quoted() ? ": write the number without quotes" : ""),
                 participant);
        return std::nullopt;
    }
    const std::optional<std::int64_t> value = node.as_int64();
    if (!value || *value < 1 || *value > kMaxMillis)
    {
        error_at("value", node,
                 prefix + key + " is " + node.int_value.canonical_decimal + ", but it must be from 1 to " +
                     std::to_string(kMaxMillis) + " (" + meaning + ")",
                 participant);
        return std::nullopt;
    }
    return *value;
}

std::optional<bool> Reader::boolean(const detail::YamlNode& node, const std::string& prefix, const std::string& key,
                                    const std::string& participant)
{
    if (has_contract_error_at(node))
    {
        return std::nullopt;
    }
    if (const std::optional<bool> value = node.as_bool())
    {
        return *value;
    }
    error_at("value", node, prefix + key + " must be true or false, not " + shown_value(node), participant);
    return std::nullopt;
}

std::optional<std::string> Reader::registry_uri(const detail::YamlNode& node)
{
    if (has_contract_error_at(node))
    {
        return std::nullopt;
    }
    const std::string_view text = node.is_string() ? std::string_view(node.string_value) : std::string_view{};
    const std::string_view scheme = "silkit://";
    const auto colon = text.rfind(':');
    std::int64_t port = -1;
    // Digits only, as the schema says: from_chars would take "-0" for 0.
    const bool hasPort = colon != std::string_view::npos && colon > scheme.size() && colon + 1 < text.size() &&
                         std::all_of(text.begin() + static_cast<std::ptrdiff_t>(colon) + 1, text.end(),
                                     [](char c) { return c >= '0' && c <= '9'; }) &&
                         std::from_chars(text.data() + colon + 1, text.data() + text.size(), port).ptr ==
                             text.data() + text.size();
    const bool plain = std::none_of(text.begin(), text.end(), [](char c) {
        return static_cast<unsigned char>(c) <= 0x20 || c == 0x7F;
    });
    if (!node.is_string() || text.rfind(scheme, 0) != 0 || !hasPort || port < 0 || port > 65535 || !plain)
    {
        error_at("value", node,
                 "registry_uri must be where the registry of the simulation listens, silkit://<host>:<port> with a "
                 "port from 0 to 65535 (e.g. silkit://127.0.0.1:8500, or silkit://0.0.0.0:8500 for other computers "
                 "too; port 0: a free port, chosen when the run starts), not " +
                     shown_value(node) + "; leave registry_uri out for a free port on 127.0.0.1");
        return std::nullopt;
    }
    return std::string(text);
}

std::optional<std::string> Reader::name(const detail::YamlNode& node, const std::string& prefix,
                                        const std::string& what, const std::string& participant)
{
    if (has_contract_error_at(node))
    {
        return std::nullopt;
    }
    if (!node.is_string() || node.string_value.empty())
    {
        error_at("value", node, prefix + "name must be the " + what + "'s name, not " + shown_value(node), participant);
        return std::nullopt;
    }
    const std::string& text = node.string_value;
    const auto control = std::find_if(text.begin(), text.end(), [](char c) {
        return static_cast<unsigned char>(c) < 0x20 || c == 0x7F;
    });
    if (control != text.end() || !vehicle_sil::detail::is_utf8(text))
    {
        char code[8];
        std::snprintf(code, sizeof(code), "%02X", control != text.end() ? static_cast<unsigned char>(*control) : 0);
        error_at("value", node,
                 prefix + "the " + what + "'s name must be text on one line" +
                     (control != text.end() ? std::string(" (it has the control character U+00") + code + ")"
                                            : std::string(" (it is not UTF-8)")) +
                     ": write the name without it",
                 participant);
        return std::nullopt;
    }
    return text;
}

std::optional<std::uint32_t> Reader::whole_number(const detail::YamlNode& node, std::uint32_t max)
{
    if (!node.is_int())
    {
        return std::nullopt;
    }
    const std::optional<std::uint64_t> value = node.as_uint64();
    if (!value || *value > max)
    {
        return std::nullopt;
    }
    return static_cast<std::uint32_t>(*value);
}

std::vector<ParamValue> Reader::read_params(const detail::YamlNode& node, const std::string& prefix, ParamSource source)
{
    std::vector<ParamValue> out;
    if (!node.is_mapping())
    {
        error_at("value", node,
                 prefix + "params must be a mapping of parameter names to values (params: { idle_rpm: 800 }), not " +
                     shown_value(node));
        return out;
    }
    std::set<std::string> seen;
    for (const detail::YamlMapEntry& entry : node.mapping_entries)
    {
        if (!seen.insert(entry.key).second)
        {
            continue; // yaml-duplicate-key already emitted
        }
        const detail::YamlNode& val = *entry.value;
        ParamValue param;
        param.name = entry.key;
        param.source = source;
        param.line = entry.key_location.line;
        if (!is_param_name(param.name))
        {
            error_at("value", entry,
                     prefix + "params: '" + param.name +
                         "' cannot be a parameter's name: use letters, digits and _ (not a digit first), as a "
                         "scenario writes it in ${...}");
            continue;
        }
        if (has_contract_error_at(val))
        {
            continue;
        }
        if (val.is_null() || val.is_sequence() || val.is_mapping())
        {
            error_at("value", val,
                     prefix + "params: " + param.name +
                         " must be one value (a number, true or false, or a text), not " + shown_value(val));
            continue;
        }
        switch (val.kind)
        {
        case detail::YamlNodeKind::Bool:
            param.kind = ParamValueKind::Bool;
            param.bool_value = val.bool_value;
            param.text = val.bool_value ? "true" : "false";
            param.quoted = false;
            break;
        case detail::YamlNodeKind::Int:
            if (!val.int_value.fits_64bit())
            {
                error_at("yaml-number-range", val,
                         prefix + "params: " + param.name + " integer '" + val.int_value.canonical_decimal +
                             "' is outside the 64-bit integer range");
                continue;
            }
            param.kind = ParamValueKind::Int;
            if (val.int_value.fits_int64())
            {
                param.int_value = *val.int_value.i64;
                param.int_is_unsigned = false;
            }
            else
            {
                param.uint_value = *val.int_value.u64;
                param.int_is_unsigned = true;
            }
            param.text = val.int_value.canonical_decimal;
            param.quoted = false;
            break;
        case detail::YamlNodeKind::Real:
            param.kind = ParamValueKind::Real;
            param.real_value = val.real_value;
            param.text = detail::canonical_real_text(val);
            param.quoted = false;
            break;
        case detail::YamlNodeKind::String:
            param.kind = ParamValueKind::String;
            param.text = val.string_value;
            param.quoted = val.is_quoted() || val.is_block_scalar();
            if (param.text.find("${") != std::string::npos)
            {
                error_at("value", val,
                         prefix + "params: " + param.name + " is " + shown_value(val) +
                             ", but a parameter's value cannot use another parameter (${...}): write the value out");
                continue;
            }
            break;
        case detail::YamlNodeKind::Null:
        case detail::YamlNodeKind::Sequence:
        case detail::YamlNodeKind::Mapping:
            continue;
        }
        out.push_back(std::move(param));
    }
    return out;
}

std::vector<CanFaultConfig> Reader::read_faults(const detail::YamlNode& node, const std::string& prefix)
{
    return detail::read_faults_from_yaml(
        node, prefix, [this](const detail::YamlNode& n) { return has_contract_error_at(n); },
        [this](std::string code, const detail::YamlNode* value_node, const detail::YamlMapEntry* key_entry,
               std::size_t fallback_line, std::string message) {
            if (value_node != nullptr)
            {
                error_at(std::move(code), *value_node, std::move(message));
            }
            else if (key_entry != nullptr)
            {
                error_at(std::move(code), *key_entry, std::move(message));
            }
            else
            {
                error(std::move(code), fallback_line, std::move(message));
            }
        });
}

} // namespace vehicle_sil::config::reader
