// SPDX-License-Identifier: MIT
//
// The "networks" section of a simulation configuration (name, kind, external CAN/Ethernet settings).
#include "config_reader.hpp"

#include <algorithm>
#include <cctype>
#include <charconv>
#include <cstdint>
#include <cstdio>
#include <map>
#include <optional>
#include <set>
#include <string>
#include <system_error>
#include <utility>
#include <vector>

namespace vehicle_sil::config::reader {

namespace {

const std::vector<std::string> kNetworkKeys = {"name", "kind", "external", "codecs"};
const std::vector<std::string> kNetworkCodecKeys = {"file", "dbc_mode"};
/// The keys of a network's "external", for each kind of network that can be connected outside.
const std::vector<std::string> kExternalCanKeys = {"bitrate"};
const std::vector<std::string> kExternalEthernetKeys = {"ethertypes", "all_frames"};
/// The highest bit rate of a CAN network that is connected outside (bit/s).
constexpr std::uint32_t kMaxCanBitrate = 1'000'000;

} // namespace

std::string kinds_text(const std::string& before, const std::string& after)
{
    std::vector<std::string> names;
    for (const NetworkKind kind : kNetworkKinds)
    {
        names.push_back(before + to_string(kind) + after);
    }
    return detail::or_list(names);
}

void Reader::read_networks(const detail::YamlNode& node, SimulationConfig& config)
{
    if (!node.is_sequence())
    {
        error_at("value", node,
                 "networks must be a list of networks (\"- name: <name>\" and " + kinds_text("\"kind: ", "\"") +
                     "), not " + shown_value(node));
        return;
    }
    std::map<std::string, std::size_t> names;
    for (std::size_t index = 0; index < node.sequence_items.size(); ++index)
    {
        const detail::YamlNode& item = *node.sequence_items[index];
        const std::string at = "networks[" + std::to_string(index) + "]";
        if (!item.is_mapping())
        {
            error_at("value", item,
                     at + " must be a network with name and kind (" + kinds_text() + "), not " + shown_value(item));
            continue;
        }
        NetworkConfig network;
        network.line = item.location.line;
        const detail::YamlNode* nameNode = item.find("name");
        const auto name = nameNode == nullptr ? std::nullopt : this->name(*nameNode, at + ": ", "network");
        const std::string prefix = name ? "network '" + *name + "': " : at + ": ";
        bool kindRead = false;
        bool hasKind = false;
        const detail::YamlNode* externalNode = nullptr;
        const detail::YamlMapEntry* codecsEntry = nullptr;
        std::set<std::string> seen;
        for (const detail::YamlMapEntry& entry : item.mapping_entries)
        {
            const std::string& key = entry.key;
            if (!seen.insert(key).second)
            {
                continue; // yaml-duplicate-key already emitted
            }
            const detail::YamlNode& child = *entry.value;
            if (key == "kind")
            {
                if (const auto kind = read_kind(child, prefix, name.value_or("")))
                {
                    network.kind = *kind;
                    kindRead = true;
                }
                hasKind = true;
            }
            else if (key == "external")
            {
                externalNode = &child; // read below: its keys depend on the kind, which may come after it
            }
            else if (key == "codecs")
            {
                codecsEntry = &entry; // read below: only allowed on kind: can
            }
            else if (key == "connect")
            {
                connect_in_file(entry, prefix + "unknown key 'connect'", kNetworkKeys, name.value_or(""));
            }
            else if (is_external_key(key))
            {
                error_at("unknown-key", entry,
                         prefix + "unknown key '" + key + "': move it into external (external: { " + key +
                             ": ... }), which says how the network behaves when it is connected outside (the keys "
                             "here: " + join(kNetworkKeys) + ")",
                         "", name.value_or(""));
            }
            else if (key != "name")
            {
                unknown_key(entry, prefix, kNetworkKeys, "", name.value_or(""));
            }
        }
        if (externalNode != nullptr && kindRead)
        {
            network.external = read_external(*externalNode, prefix, network.kind, name.value_or(""));
        }
        if (codecsEntry != nullptr && kindRead)
        {
            read_network_codecs(*codecsEntry, prefix, network.kind, name.value_or(""), network.codecs);
        }
        if (nameNode == nullptr)
        {
            error("missing-key", network.line, at + " has no name: add name: <the network's name>");
        }
        if (!hasKind)
        {
            error("missing-key", network.line, prefix + "no kind: add " + kinds_text("kind: "), "", name.value_or(""));
        }
        if (!name)
        {
            continue;
        }
        const auto [it, inserted] = names.emplace(*name, network.line);
        if (!inserted)
        {
            error("duplicate-name", network.line,
                  "network '" + *name + "' is listed twice (first at line " + std::to_string(it->second) +
                      "); remove one, or give it another name",
                  "", *name);
            continue;
        }
        // A network without a valid kind stays in the list, so that the ECUs on it are not
        // reported again as on an unknown network; it is not checked.
        network.name = *name;
        network.valid = kindRead;
        config.networks.push_back(std::move(network));
    }
}

std::optional<NetworkKind> Reader::read_kind(const detail::YamlNode& node, const std::string& prefix,
                                             const std::string& network)
{
    if (has_contract_error_at(node))
    {
        return std::nullopt;
    }
    if (node.is_string())
    {
        if (const auto kind = network_kind_named(node.string_value))
        {
            return kind;
        }
    }
    const std::string low = node.is_string() ? lower(node.string_value) : std::string{};
    error_at("value", node,
             prefix + "kind is " + shown_value(node) + ": write " +
                 (network_kind_named(low) ? low + " (lower case)" : kinds_text() + " (the kinds of network there are)"),
             "", network);
    return std::nullopt;
}

std::optional<NetworkExternal> Reader::read_external(const detail::YamlNode& node, const std::string& prefix,
                                                     NetworkKind kind, const std::string& network)
{
    if (kind != NetworkKind::Can && kind != NetworkKind::Ethernet)
    {
        error_at("value", node,
                 prefix + "external is for a network that can be connected outside (can, ethernet); there is no bridge "
                          "for a " + to_string(kind) + " network, so it runs on SIL Kit only: remove external",
                 "", network);
        return std::nullopt;
    }
    const bool can = kind == NetworkKind::Can;
    const std::vector<std::string>& keys = can ? kExternalCanKeys : kExternalEthernetKeys;
    const std::vector<std::string>& otherKeys = can ? kExternalEthernetKeys : kExternalCanKeys;
    const std::string example = can ? "external: { bitrate: 500000 }" : "external: { ethertypes: [0x88b5] }";
    if (!node.is_mapping())
    {
        error_at("value", node,
                 prefix + "external must be a mapping (the keys of " + (can ? "a can" : "an ethernet") +
                     " network: " + join(keys) + "), e.g. " + example + ", not " + shown_value(node),
                 "", network);
        return std::nullopt;
    }
    const std::string at = prefix + "external.";
    NetworkExternal external;
    external.line = node.location.line;
    bool ok = true;
    const detail::YamlNode* allFramesNode = nullptr;
    std::set<std::string> seen;
    for (const detail::YamlMapEntry& entry : node.mapping_entries)
    {
        const std::string& key = entry.key;
        if (!seen.insert(key).second)
        {
            ok = false;
            continue; // yaml-duplicate-key already emitted
        }
        const detail::YamlNode& child = *entry.value;
        if (key == "connect")
        {
            connect_in_file(entry, at + "connect", keys, network);
            ok = false;
        }
        else if (std::find(keys.begin(), keys.end(), key) == keys.end())
        {
            if (std::find(otherKeys.begin(), otherKeys.end(), key) != otherKeys.end())
            {
                error_at("unknown-key", entry,
                         prefix + "external: unknown key '" + key + "': it is for " + (can ? "an ethernet" : "a can") +
                             " network, and this one is " + to_string(kind) + " (the keys here: " + join(keys) + ")",
                         "", network);
            }
            else
            {
                unknown_key(entry, prefix + "external: ", keys, "", network);
            }
            ok = false;
        }
        else if (key == "bitrate")
        {
            if (has_contract_error_at(child))
            {
                ok = false;
                continue;
            }
            const auto value = whole_number(child, kMaxCanBitrate);
            if (!value || *value == 0)
            {
                error_at("value", child,
                         at + "bitrate must be the bit rate in bit/s, a whole number from 1 to " +
                             std::to_string(kMaxCanBitrate) + " (e.g. 500000), not " + shown_value(child),
                         "", network);
                ok = false;
                continue;
            }
            external.bitrate = *value;
        }
        else if (key == "ethertypes")
        {
            ok = read_ethertypes(child, at, network, external.ethertypes) && ok;
        }
        else // all_frames
        {
            const auto value = boolean(child, at, key, "");
            if (!value)
            {
                ok = false;
                continue;
            }
            external.all_frames = *value;
            allFramesNode = &child;
        }
    }
    if (external.all_frames && !external.ethertypes.empty())
    {
        error_at("value", *allFramesNode,
                 at + "all_frames: true passes every frame, so it cannot go with ethertypes: keep one or the other",
                 "", network);
        ok = false;
    }
    return ok ? std::optional(std::move(external)) : std::nullopt;
}

void Reader::connect_in_file(const detail::YamlMapEntry& entry, const std::string& what,
                             const std::vector<std::string>& keys, const std::string& network)
{
    error_at("unknown-key", entry,
             what + ": where a network is connected is not written in the file, since it differs from PC to PC: "
                    "remove connect, and give it when you start: vehicle_sil_launch check|run --connect " +
                 (network.empty() ? std::string("<network>") : network) +
                 "=<target> <file> (the keys here: " + join(keys) + ")",
             "", network);
}

bool Reader::is_external_key(const std::string& key)
{
    return std::find(kExternalCanKeys.begin(), kExternalCanKeys.end(), key) != kExternalCanKeys.end() ||
           std::find(kExternalEthernetKeys.begin(), kExternalEthernetKeys.end(), key) != kExternalEthernetKeys.end();
}

bool Reader::read_ethertypes(const detail::YamlNode& node, const std::string& at, const std::string& network,
                             std::vector<std::uint16_t>& out)
{
    constexpr const char* kForms = "0x88b5, 34997, or \"0x88b5\" in quotes";
    if (!node.is_sequence())
    {
        error_at("value", node,
                 at + "ethertypes must be a list of EtherTypes (" + kForms + "), e.g. ethertypes: [0x88b5, 0x0800], not " +
                     shown_value(node),
                 "", network);
        return false;
    }
    if (node.sequence_items.empty())
    {
        error_at("value", node,
                 at + "ethertypes is empty: list the EtherTypes to pass, e.g. ethertypes: [0x88b5], or remove ethertypes",
                 "", network);
        return false;
    }
    bool ok = true;
    for (std::size_t index = 0; index < node.sequence_items.size(); ++index)
    {
        const detail::YamlNode& item = *node.sequence_items[index];
        if (has_contract_error_at(item))
        {
            ok = false;
            continue;
        }
        const auto value = ethertype(item);
        if (!value)
        {
            error_at("value", item,
                     at + "ethertypes[" + std::to_string(index) + "] must be an EtherType from 0 to 0xFFFF (" + kForms +
                         "), not " + shown_value(item),
                     "", network);
            ok = false;
            continue;
        }
        if (std::find(out.begin(), out.end(), *value) != out.end())
        {
            char text[8];
            std::snprintf(text, sizeof(text), "0x%04x", static_cast<unsigned>(*value));
            error_at("value", item, at + "ethertypes lists " + text + " twice: keep one", "", network);
            ok = false;
            continue;
        }
        out.push_back(*value);
    }
    return ok;
}

std::optional<std::uint16_t> Reader::ethertype(const detail::YamlNode& node)
{
    if (node.is_string() && node.is_quoted())
    {
        const std::string_view text = node.string_value;
        if (text.size() < 3 || text.size() > 6 || text[0] != '0' || (text[1] != 'x' && text[1] != 'X') ||
            !std::all_of(text.begin() + 2, text.end(),
                         [](char c) { return std::isxdigit(static_cast<unsigned char>(c)) != 0; }))
        {
            return std::nullopt;
        }
        std::uint32_t value = 0;
        const char* end = text.data() + text.size();
        const auto [ptr, ec] = std::from_chars(text.data() + 2, end, value, 16);
        return ec == std::errc{} && ptr == end && value <= 0xFFFF ? std::optional(static_cast<std::uint16_t>(value))
                                                                  : std::nullopt;
    }
    const auto value = whole_number(node, 0xFFFF);
    return value ? std::optional(static_cast<std::uint16_t>(*value)) : std::nullopt;
}

void Reader::read_network_codecs(const detail::YamlMapEntry& codecsEntry, const std::string& prefix, NetworkKind kind,
                                 const std::string& network, std::vector<NetworkCodecConfig>& out)
{
    const detail::YamlNode& node = *codecsEntry.value;
    if (kind != NetworkKind::Can)
    {
        error_at("value", codecsEntry,
                 prefix + "codecs is only supported on CAN networks (kind: can), not on a " + to_string(kind) +
                     " network: remove codecs",
                 "", network);
        return;
    }
    if (!node.is_sequence())
    {
        error_at("value", node,
                 prefix + "codecs must be a list of codec file paths or { file: <path>, dbc_mode: auto|raw|j1939 } "
                          "mappings, not " +
                     shown_value(node),
                 "", network);
        return;
    }
    const auto read_file_path = [&](const detail::YamlNode& scalar, const std::string& at,
                                    std::string& fileOut) -> bool {
        if (!scalar.is_string() || scalar.string_value.empty())
        {
            error_at("value", scalar,
                     at + " must be a non-empty codec file path string, not " + shown_value(scalar), "", network);
            return false;
        }
        const std::string& text = scalar.string_value;
        const auto control = std::find_if(text.begin(), text.end(), [](char c) {
            return static_cast<unsigned char>(c) < 0x20 || c == 0x7F;
        });
        if (control != text.end() || !vehicle_sil::detail::is_utf8(text))
        {
            error_at("value", scalar,
                     at + " must be UTF-8 text on one line without control characters", "", network);
            return false;
        }
        if (text.find('\\') != std::string::npos)
        {
            error_at("value", scalar,
                     at + " has '\\': write '/' between directories (e.g. codecs/j1939.yaml)", "", network);
            return false;
        }
        if (text.front() == '/' ||
            (text.size() >= 2 && text[1] == ':' && std::isalpha(static_cast<unsigned char>(text[0])) != 0))
        {
            error_at("value", scalar,
                     at + " is an absolute path: give a relative path from the configuration file's directory "
                          "(e.g. codecs/j1939.yaml)",
                     "", network);
            return false;
        }
        bool lastWasDir = false;
        bool hasSegment = false;
        for (std::size_t pos = 0; pos <= text.size();)
        {
            const std::size_t end = std::min(text.find('/', pos), text.size());
            const std::string_view seg(text.data() + pos, end - pos);
            if (seg.empty())
            {
                error_at("value", scalar,
                         at + " is not a valid file path: write '/' between directory names without '//' or trailing '/'",
                         "", network);
                return false;
            }
            if (seg == "..")
            {
                error_at("value", scalar,
                         at + " goes up a directory (..): a configuration reads only codec files in its own directory "
                              "and below it",
                         "", network);
                return false;
            }
            if (seg == ".")
            {
                lastWasDir = true;
            }
            else
            {
                hasSegment = true;
                lastWasDir = false;
            }
            pos = end + 1;
        }
        if (!hasSegment || lastWasDir)
        {
            error_at("value", scalar,
                     at + " must name a file, not a directory (e.g. codecs/j1939.yaml)", "", network);
            return false;
        }
        fileOut = text;
        return true;
    };

    for (std::size_t index = 0; index < node.sequence_items.size(); ++index)
    {
        const detail::YamlNode& item = *node.sequence_items[index];
        const std::string at = prefix + "codecs[" + std::to_string(index) + "]";
        const std::size_t itemLine = item.location.line;
        if (!item.is_mapping() && !item.is_sequence())
        {
            NetworkCodecConfig entry;
            entry.line = itemLine;
            if (read_file_path(item, at, entry.file))
            {
                out.push_back(std::move(entry));
            }
            continue;
        }
        if (!item.is_mapping())
        {
            error_at("value", item,
                     at + " must be a codec file path string or mapping ({ file: <path>, dbc_mode: auto|raw|j1939 }), not " +
                         shown_value(item),
                     "", network);
            continue;
        }
        NetworkCodecConfig entry;
        entry.line = itemLine;
        bool ok = true;
        bool hasFile = false;
        std::set<std::string> seen;
        for (const detail::YamlMapEntry& mapEntry : item.mapping_entries)
        {
            const std::string& key = mapEntry.key;
            if (!seen.insert(key).second)
            {
                ok = false; // yaml-duplicate-key already emitted
                continue;
            }
            const detail::YamlNode& child = *mapEntry.value;
            if (key == "file")
            {
                hasFile = true;
                ok = read_file_path(child, at + ".file", entry.file) && ok;
            }
            else if (key == "dbc_mode")
            {
                const std::string modeText = child.is_string() ? child.string_value : std::string{};
                if (modeText == "auto")
                {
                    entry.dbc_mode = can_codec::DbcMode::Auto;
                }
                else if (modeText == "raw")
                {
                    entry.dbc_mode = can_codec::DbcMode::Raw;
                }
                else if (modeText == "j1939")
                {
                    entry.dbc_mode = can_codec::DbcMode::J1939;
                }
                else
                {
                    error_at("value", child,
                             at + ".dbc_mode must be auto, raw, or j1939, not " + shown_value(child), "", network);
                    ok = false;
                }
            }
            else
            {
                unknown_key(mapEntry, at + ": ", kNetworkCodecKeys, "", network);
                ok = false;
            }
        }
        if (!hasFile)
        {
            error("missing-key", itemLine, at + " has no file: add file: <codec file path>", "", network);
            ok = false;
        }
        if (ok)
        {
            out.push_back(std::move(entry));
        }
    }
}

} // namespace vehicle_sil::config::reader
