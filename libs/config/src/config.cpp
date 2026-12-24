// SPDX-License-Identifier: MIT
#include "vehicle_sil/config/config.hpp"

#include "config_reader.hpp"
#include "vehicle_sil/core/registry_uri.hpp"
#include "vehicle_sil/process/paths.hpp"

#include <algorithm>
#include <array>
#include <cctype>
#include <charconv>
#include <cmath>
#include <optional>
#include <set>
#include <string>
#include <string_view>
#include <system_error>
#include <utility>
#include <vector>

namespace vehicle_sil::config {

namespace reader {

namespace {

// The lists of keys (k...Keys) are what the message of an unknown key shows. Most readers take a key in a branch of
// their own (key == "..."), not from the list: a key with a new branch must be added to its list too, or the JSON
// Schema (schema/) and its test (tests/schema), which compare with the lists in the messages, pass without the key.
const std::vector<std::string> kTopKeys = {"vehicle_sil_simulation",
                                           "registry_uri", "time_step_ms", "networks",
                                           "participants", "variants", "params", "faults"};
const std::vector<std::string> kPeerKeys = {"vehicle_sil_peer", "name", "command"};

bool path_belongs_to_part(std::string_view path, std::string_view part) noexcept
{
    if (path.size() < part.size() || path.substr(0, part.size()) != part)
    {
        return false;
    }
    return path.size() == part.size() || path[part.size()] == '.' || path[part.size()] == '[';
}

} // namespace

std::string lower(std::string_view text)
{
    std::string out(text);
    std::transform(out.begin(), out.end(), out.begin(), [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
    return out;
}

bool is_word_char(char c)
{
    return std::isalnum(static_cast<unsigned char>(c)) != 0 || c == '_';
}

bool all_ascii(const std::string& text)
{
    return std::all_of(text.begin(), text.end(), [](char c) { return static_cast<unsigned char>(c) < 0x80; });
}

bool is_valid_map_network_key(std::string_view name) noexcept
{
    return !name.empty() && name.front() != '-' && name.find('=') == std::string_view::npos;
}

bool is_valid_network_name_text(std::string_view text) noexcept
{
    if (text.empty())
    {
        return false;
    }
    const bool hasControl = std::any_of(text.begin(), text.end(), [](char c) {
        return static_cast<unsigned char>(c) < 0x20 || c == 0x7F;
    });
    return !hasControl && vehicle_sil::detail::is_utf8(text);
}

std::string_view launcher_argument(std::string_view argument)
{
    for (const std::string_view reserved : kLauncherArguments)
    {
        if (argument == reserved ||
            (argument.size() > reserved.size() && argument.substr(0, reserved.size()) == reserved &&
             argument[reserved.size()] == '='))
        {
            return reserved;
        }
    }
    return {};
}

std::string join_words(const std::vector<std::string>& words)
{
    std::string out;
    for (const std::string& word : words)
    {
        out += (out.empty() ? "" : " ") + word;
    }
    return out;
}

Reader::Reader(const detail::YamlNode& root, const std::vector<detail::YamlContractError>& contract_errors,
               bool json_mode, std::vector<Finding>& findings, const PeerFileReader& read_peer) :
  root_(root), contract_errors_(contract_errors), json_mode_(json_mode), findings_(findings), read_peer_(read_peer)
{
    for (const detail::YamlContractError& err : contract_errors_)
    {
        if (err.code == "yaml-number-spelling" || err.code == "yaml-number-range")
        {
            contract_value_errors_.emplace(err.path, err.location.line, err.location.column);
        }
    }
}

void Reader::add(Severity severity, std::string code, detail::YamlLocation loc, std::string path, std::string message,
                 std::string participant, std::string network, std::string detail_text)
{
    findings_.push_back(Finding{severity, std::move(code), std::move(message), loc.line, std::move(participant),
                                std::move(network), std::move(detail_text), {}, {}, loc.column, std::move(path)});
}

void Reader::error(std::string code, std::size_t line, std::string message, std::string participant, std::string network)
{
    add(Severity::Error, std::move(code), detail::YamlLocation{line, 0}, {}, std::move(message), std::move(participant),
        std::move(network));
}

void Reader::error_at(std::string code, const detail::YamlNode& node, std::string message, std::string participant,
                      std::string network)
{
    add(Severity::Error, std::move(code), node.location, node.path, std::move(message), std::move(participant),
        std::move(network));
}

void Reader::error_at(std::string code, const detail::YamlMapEntry& entry, std::string message, std::string participant,
                      std::string network)
{
    const std::string path = entry.value ? entry.value->path : entry.key;
    add(Severity::Error, std::move(code), entry.key_location, path, std::move(message), std::move(participant),
        std::move(network));
}

void Reader::note(std::string code, std::size_t line, std::string message, std::string participant)
{
    add(Severity::Note, std::move(code), detail::YamlLocation{line, 0}, {}, std::move(message), std::move(participant));
}

void Reader::note_at(std::string code, const detail::YamlNode& node, std::string message, std::string participant)
{
    add(Severity::Note, std::move(code), node.location, node.path, std::move(message), std::move(participant));
}

void Reader::unreadable(std::string code, detail::YamlLocation loc, std::string path, std::string message)
{
    findings_.clear();
    add(Severity::Error, std::move(code), loc, std::move(path), std::move(message));
}

bool Reader::any_error_since(std::size_t before) const
{
    return std::any_of(findings_.begin() + static_cast<std::ptrdiff_t>(before), findings_.end(),
                       [](const Finding& f) { return f.severity == Severity::Error; });
}

bool Reader::has_error(const std::vector<Finding>& findings)
{
    return std::any_of(findings.begin(), findings.end(), [](const Finding& f) { return f.severity == Severity::Error; });
}

void Reader::add_with_prefix(const Finding& f, const std::string& prefix)
{
    add(f.severity, f.code, detail::YamlLocation{f.line, f.column}, f.path, prefix + f.message, f.participant,
        f.network, f.detail);
}

void Reader::record_command_part(const std::string& key)
{
    if (std::find(std::begin(kCommandParts), std::end(kCommandParts), key) != std::end(kCommandParts) &&
        std::find(command_parts_with_errors_.begin(), command_parts_with_errors_.end(), key) ==
            command_parts_with_errors_.end())
    {
        command_parts_with_errors_.push_back(key);
    }
}

void Reader::note_command_part(const std::string& key, std::size_t before)
{
    if (any_error_since(before))
    {
        record_command_part(key);
    }
}

void Reader::emit_contract_errors()
{
    for (const detail::YamlContractError& err : contract_errors_)
    {
        std::string message = err.message;
        if (!err.path.empty() && message.rfind(err.path, 0) != 0)
        {
            message = err.path + ": " + message;
        }
        add(Severity::Error, err.code, err.location, err.path, std::move(message), {}, {}, err.detail);
        for (const std::string_view part : kCommandParts)
        {
            if (path_belongs_to_part(err.path, part))
            {
                record_command_part(std::string(part));
            }
        }
    }
}

bool Reader::has_contract_error_at(const detail::YamlNode& node) const
{
    return contract_value_errors_.find(ValueErrorKey{node.path, node.location.line, node.location.column}) !=
           contract_value_errors_.end();
}

void Reader::unknown_key(const detail::YamlMapEntry& entry, const std::string& prefix,
                         const std::vector<std::string>& known, std::string participant, std::string network)
{
    const std::string guess = detail::closest(entry.key, known);
    error_at("unknown-key", entry,
             prefix + "unknown key '" + entry.key + "': " +
                 (guess.empty() ? "remove it, or use one of the keys here (" + join(known) + ")"
                                : "did you mean '" + guess + "'? (the keys here: " + join(known) + ")"),
             std::move(participant), std::move(network));
}

std::string Reader::shown_value(const detail::YamlNode& node)
{
    switch (node.kind)
    {
    case detail::YamlNodeKind::Mapping:
        return "a mapping";
    case detail::YamlNodeKind::Sequence:
        return "a list";
    case detail::YamlNodeKind::Null:
        return node.raw.empty() ? "empty" : "'" + node.raw + "'";
    case detail::YamlNodeKind::String:
        return (node.is_quoted() || node.is_block_scalar()) ? "the text \"" + node.string_value + "\""
                                                            : "'" + node.string_value + "'";
    case detail::YamlNodeKind::Bool:
        return "'" + (node.raw.empty() ? std::string(node.bool_value ? "true" : "false") : node.raw) + "'";
    case detail::YamlNodeKind::Int:
        return "'" + (node.raw.empty() ? node.int_value.canonical_decimal : node.raw) + "'";
    case detail::YamlNodeKind::Real:
        return "'" + node.raw + "'";
    }
    return "empty";
}

std::optional<SimulationConfig> Reader::read()
{
    if (!root_.is_mapping())
    {
        unreadable("not-a-configuration", root_.location, root_.path,
                   "the file is not a configuration: it must be a mapping with vehicle_sil_simulation: " +
                       std::to_string(kSimulationFormat) + ", networks and participants (docs/simulation-config.md)");
        return std::nullopt;
    }

    // Check format version first so an older simulation file always reports a clean migration
    // diagnostic before field-level contract findings.
    if (const detail::YamlNode* ver = root_.find("vehicle_sil_simulation"); ver != nullptr && ver->is_int())
    {
        const std::optional<std::int64_t> version = ver->as_int64();
        const bool accepted =
            version.has_value() &&
            (*version == kSimulationFormat || (json_mode_ && *version == kLegacyJsonSimulationFormat));
        if (!accepted)
        {
            const std::string written = version ? std::to_string(*version) : ver->int_value.canonical_decimal;
            if (!json_mode_ && version && (*version == 1 || *version == kLegacyJsonSimulationFormat))
            {
                unreadable("format-version", ver->location, ver->path,
                           "vehicle_sil_simulation is " + written +
                               ", but this vehicle_sil_launch reads YAML format " +
                               std::to_string(kSimulationFormat) +
                               " only (YAML 1.2 Core): inspect with python3 -m vehicle_sil_control migrate-check <file> "
                               "(set PYTHONPATH=<tools>/python with PyYAML in prebuilt tools) before updating to format " +
                               std::to_string(kSimulationFormat) +
                               ", or use the vehicle-sil that the file was written for");
            }
            else
            {
                unreadable("format-version", ver->location, ver->path,
                           "vehicle_sil_simulation is " + written + ", but this vehicle_sil_launch reads format " +
                               std::to_string(kSimulationFormat) +
                               (json_mode_ ? " (or legacy JSON format " +
                                                 std::to_string(kLegacyJsonSimulationFormat) + ")"
                                           : "") +
                               " only: use the vehicle-sil that the file was written for");
            }
            return std::nullopt;
        }
    }

    emit_contract_errors();

    SimulationConfig config;
    bool hasVersion = false;
    bool hasScenarioVersion = false;
    bool hasScenarioTemplateVersion = false;
    bool hasNetworks = false;
    bool hasParticipants = false;
    std::size_t participantsLine = 0;
    const detail::YamlNode* variantsNode = nullptr;
    std::set<std::string> seen;

    for (const detail::YamlMapEntry& entry : root_.mapping_entries)
    {
        const std::string& key = entry.key;
        if (!seen.insert(key).second)
        {
            record_command_part(key);
            continue; // yaml-duplicate-key already emitted by parse_yaml_contract
        }
        const detail::YamlNode& child = *entry.value;
        if (key == "variants")
        {
            variantsNode = &child; // read after the participants it changes
        }
        else if (key == "params")
        {
            config.params = read_params(child, "", ParamSource::Configuration);
        }
        else if (key == "faults")
        {
            config.faults = read_faults(child, "");
        }
        else if (key == "vehicle_sil_simulation")
        {
            hasVersion = true;
            if (!child.is_int() && !has_contract_error_at(child))
            {
                error_at("format-version", child,
                         "vehicle_sil_simulation must be the format version " + std::to_string(kSimulationFormat) +
                             ", not " + shown_value(child) + ": write vehicle_sil_simulation: " +
                             std::to_string(kSimulationFormat));
            }
        }
        else if (key == "registry_uri")
        {
            const std::size_t before = findings_.size();
            config.registry_uri = registry_uri(child);
            note_command_part(key, before);
            if (config.registry_uri && !is_loopback_registry_uri(*config.registry_uri))
            {
                note_at("registry-on-network", child,
                        "registry_uri " + *config.registry_uri +
                            " is not a loopback address: the registry and the participants listen on the network, "
                            "where anyone who reaches this computer can join the simulation (SIL Kit does not "
                            "authenticate); run gives the participants it starts " +
                            std::string(kListenOnNetworkVariable) +
                            "=1 and shows it with the command of a participant you start yourself: set it for every "
                            "participant on this computer that connects to the registry at a loopback address; to keep "
                            "the simulation on this computer, use 127.0.0.1 or leave registry_uri out");
            }
        }
        else if (key == "time_step_ms")
        {
            config.time_step_ms =
                millis(child, "", key, "milliseconds of virtual time between two steps of the launcher's controller");
        }
        else if (key == "networks")
        {
            hasNetworks = true;
            read_networks(child, config);
        }
        else if (key == "participants")
        {
            hasParticipants = true;
            participantsLine = entry.key_location.line;
            const std::size_t before = findings_.size();
            read_participants(child, config);
            note_command_part(key, before);
        }
        else
        {
            if (key == "vehicle_sil_scenario")
            {
                hasScenarioVersion = true;
            }
            else if (key == "vehicle_sil_scenario_template")
            {
                hasScenarioTemplateVersion = true;
            }
            unknown_key(entry, "", kTopKeys);
        }
    }
    if (!hasVersion && (hasScenarioVersion || hasScenarioTemplateVersion))
    {
        const std::string what = hasScenarioVersion ? "a scenario (vehicle_sil_scenario)"
                                                    : "a scenario template (vehicle_sil_scenario_template)";
        findings_.insert(findings_.begin(),
                         Finding{Severity::Error, "not-a-configuration",
                                 "this file looks like " + what +
                                     ", not a simulation configuration (vehicle_sil_simulation): pass the simulation "
                                     "configuration file first, and scenario files after it (or with --scenario)",
                                 0, "", ""});
    }
    if (!hasVersion)
    {
        error("missing-key", 0,
              "the file has no vehicle_sil_simulation (the format version): add vehicle_sil_simulation: " +
                  std::to_string(kSimulationFormat));
    }
    if (!hasNetworks)
    {
        error("missing-key", 0,
              "the file has no networks: add networks, a list of the networks with name and kind (" + kinds_text() +
                  ")");
    }
    if (!hasParticipants)
    {
        error("missing-key", 0,
              "the file has no participants: add participants, a list of the participants with name and command");
    }
    config.participants_line = participantsLine;
    if (variantsNode != nullptr)
    {
        const std::size_t before = findings_.size();
        read_variants(*variantsNode, config);
        note_command_part("variants", before);
    }
    check_network_names(config);
    check_j1939_nodes(config);
    return config;
}

std::optional<PeerConfig> Reader::read_peer()
{
    if (!root_.is_mapping())
    {
        unreadable("not-a-peer-definition", root_.location, root_.path,
                   "the file is not a peer definition: it must be a mapping with vehicle_sil_peer: " +
                       std::to_string(kPeerFormat) + ", name and command (docs/simulation-config.md)");
        return std::nullopt;
    }

    if (const detail::YamlNode* ver = root_.find("vehicle_sil_peer"); ver != nullptr && ver->is_int())
    {
        const std::optional<std::int64_t> version = ver->as_int64();
        if (!version.has_value() || *version != kPeerFormat)
        {
            const std::string written = version ? std::to_string(*version) : ver->int_value.canonical_decimal;
            unreadable("format-version", ver->location, ver->path,
                       "vehicle_sil_peer is " + written + ", but this vehicle_sil_launch reads peer format " +
                           std::to_string(kPeerFormat) + " only: use the vehicle-sil that the file was written for");
            return std::nullopt;
        }
    }

    const std::size_t before = findings_.size();
    emit_contract_errors();

    PeerConfig peer;
    const std::size_t peerLine = root_.location.line;
    std::size_t commandLine = peerLine;
    bool hasVersion = false;
    bool hasName = false;
    bool hasCommand = false;
    const detail::YamlNode* nameNode = nullptr;
    const detail::YamlNode* commandNode = nullptr;
    std::set<std::string> seen;

    for (const detail::YamlMapEntry& entry : root_.mapping_entries)
    {
        const std::string& key = entry.key;
        if (!seen.insert(key).second)
        {
            continue; // yaml-duplicate-key already emitted by parse_yaml_contract
        }
        const detail::YamlNode& child = *entry.value;
        if (key == "vehicle_sil_peer")
        {
            hasVersion = true;
            if (!child.is_int() && !has_contract_error_at(child))
            {
                error_at("format-version", child,
                         "vehicle_sil_peer must be the format version " + std::to_string(kPeerFormat) + ", not " +
                             shown_value(child) + ": write vehicle_sil_peer: " + std::to_string(kPeerFormat));
            }
        }
        else if (key == "name")
        {
            hasName = true;
            nameNode = &child;
        }
        else if (key == "command")
        {
            hasCommand = true;
            commandLine = entry.key_location.line;
            commandNode = &child;
        }
        else
        {
            unknown_key(entry, "", kPeerKeys);
        }
    }

    if (!hasVersion)
    {
        error("missing-key", 0,
              "the peer definition has no vehicle_sil_peer (the format version): add vehicle_sil_peer: " +
                  std::to_string(kPeerFormat));
    }
    if (!hasName)
    {
        error("missing-key", peerLine,
              "the peer definition has no name: add name: <the participant's default name>");
    }
    else if (nameNode != nullptr)
    {
        if (const auto parsedName = this->name(*nameNode, "", "participant"))
        {
            if (check_participant_name(*nameNode, *parsedName, "", *parsedName))
            {
                peer.name = *parsedName;
            }
        }
    }
    if (!hasCommand)
    {
        error("missing-key", peerLine,
              "the peer definition has no command: add command: [<path of the executable>]");
    }
    else if (commandNode != nullptr)
    {
        ParticipantConfig tmp;
        tmp.name = peer.name;
        tmp.command_line = commandLine;
        read_command(*commandNode, "", peer.name, tmp);
        peer.command = std::move(tmp.command);
    }

    if (any_error_since(before) || peer.name.empty() || peer.command.empty())
    {
        return std::nullopt;
    }
    return peer;
}

bool Reader::check_standalone_peer_arguments(const PeerConfig& peer)
{
    ParticipantConfig tmp;
    tmp.name = peer.name;
    tmp.command = peer.command;
    tmp.describe = true;
    tmp.command_line = root_.location.line;
    for (const detail::YamlMapEntry& entry : root_.mapping_entries)
    {
        if (entry.key == "command")
        {
            tmp.command_line = entry.key_location.line;
            break;
        }
    }
    return check_arguments("", tmp.name, tmp);
}

} // namespace reader

namespace {

/// The simulation waits for its required participants: at least one enabled participant must be
/// required.
void check_required(const SimulationConfig& config, std::vector<Finding>& findings)
{
    if (config.participants.empty() || std::any_of(config.participants.begin(), config.participants.end(),
                                                   [](const ParticipantConfig& p) { return p.enabled && p.required; }))
    {
        return;
    }
    // The disabled participants that would be waited for: enabling one of them helps.
    std::vector<std::string> disabled;
    bool anyEnabled = false;
    for (const auto& p : config.participants)
    {
        anyEnabled = anyEnabled || p.enabled;
        if (!p.enabled && p.required && !p.name.empty())
        {
            disabled.push_back(p.name);
        }
    }
    std::string message;
    if (!anyEnabled)
    {
        message = "every participant is disabled (enabled: false, or --disable), so the simulation has no participant "
                  "to wait for: enable at least one (enabled: true, or --enable <name>)";
    }
    else if (disabled.empty())
    {
        message = "every participant has required: false, but the simulation starts when its required participants "
                  "have joined, so it needs at least one: remove required: false from the participants it must wait "
                  "for (an ecu_main executable is always required)";
    }
    else
    {
        message = "every enabled participant has required: false (disabled: " + detail::join(disabled) +
                  "), but the simulation starts when its required participants have joined, so it needs at least one: "
                  "enable a required participant, or remove required: false from the participants it must wait for "
                  "(an ecu_main executable is always required)";
    }
    findings.push_back(Finding{Severity::Error, "no-required-participant", std::move(message), config.participants_line,
                               "", ""});
}

detail::YamlContractMode resolve_contract_mode(std::string_view text, ConfigInputFormat format) noexcept
{
    if (format == ConfigInputFormat::Yaml)
    {
        return detail::YamlContractMode::Yaml;
    }
    if (format == ConfigInputFormat::Json)
    {
        return detail::YamlContractMode::Json;
    }
    if (text.substr(0, 3) == "\xEF\xBB\xBF")
    {
        text.remove_prefix(3);
    }
    const auto first = text.find_first_not_of(" \t\r\n");
    return first != std::string_view::npos && text[first] == '{' ? detail::YamlContractMode::Json
                                                                  : detail::YamlContractMode::Yaml;
}

bool is_fatal_contract_error(const detail::YamlContractError& err) noexcept
{
    return err.code == "yaml-syntax" || err.code == "yaml-version" || err.code == "yaml-limit";
}

} // namespace

ConfigInputFormat config_input_format_for_path(const std::filesystem::path& path)
{
    const std::string ext = reader::lower(process::utf8_from_path(path.extension()));
    if (ext == ".yaml" || ext == ".yml")
    {
        return ConfigInputFormat::Yaml;
    }
    if (ext == ".json")
    {
        return ConfigInputFormat::Json;
    }
    return ConfigInputFormat::Auto;
}

const char* to_string(ParticipantRole role)
{
    switch (role)
    {
    case ParticipantRole::Ecu:
        return "ecu";
    case ParticipantRole::Test:
        return "test";
    case ParticipantRole::Bridge:
        return "bridge";
    }
    return "";
}

std::optional<ParticipantRole> participant_role_named(std::string_view name) noexcept
{
    for (const ParticipantRole role : kParticipantRoles)
    {
        if (name == to_string(role))
        {
            return role;
        }
    }
    return std::nullopt;
}

const char* to_string(CanFaultDirection direction)
{
    switch (direction)
    {
    case CanFaultDirection::Tx:
        return "tx";
    case CanFaultDirection::Rx:
        return "rx";
    case CanFaultDirection::Both:
        return "both";
    }
    return "";
}

std::optional<CanFaultDirection> can_fault_direction_named(std::string_view name) noexcept
{
    for (const CanFaultDirection dir : kCanFaultDirections)
    {
        if (name == to_string(dir))
        {
            return dir;
        }
    }
    return std::nullopt;
}

const char* param_source_name(ParamSource source)
{
    switch (source)
    {
    case ParamSource::Scenario: return "scenario";
    case ParamSource::Configuration: return "configuration";
    case ParamSource::Variant: return "variant";
    case ParamSource::Case: return "case";
    case ParamSource::CommandLine: return "command_line";
    case ParamSource::RequestFile: return "request_file";
    case ParamSource::TemplateDefault: return "template_default";
    case ParamSource::TemplateCall: return "template_call";
    }
    return "configuration";
}

const char* param_source_text(ParamSource source)
{
    switch (source)
    {
    case ParamSource::Scenario: return "the scenario's params";
    case ParamSource::Configuration: return "the configuration's params";
    case ParamSource::Variant: return "the variant's params";
    case ParamSource::Case: return "the case's params";
    case ParamSource::CommandLine: return "--param";
    case ParamSource::RequestFile: return "the request file's params";
    case ParamSource::TemplateDefault: return "the template's default";
    case ParamSource::TemplateCall: return "the template call's params";
    }
    return "the configuration's params";
}

std::string format_call_stack_text(const std::vector<SourceFrame>& stack, std::string_view line_prefix)
{
    std::string detail;
    for (auto it = stack.rbegin(); it != stack.rend(); ++it)
    {
        if (!detail.empty())
        {
            detail += '\n';
        }
        detail += line_prefix;
        detail += "called from: ";
        detail += it->file.empty() ? "line " + std::to_string(it->line) : it->file + ":" + std::to_string(it->line);
        std::string meta;
        if (!it->name.empty())
        {
            meta += "step '" + it->name + "'";
        }
        for (const SourceParam& p : it->params)
        {
            if (!meta.empty())
            {
                meta += ", ";
            }
            meta += p.name + " = " + (p.quoted ? "\"" + p.text + "\"" : p.text);
        }
        if (!meta.empty())
        {
            detail += " (" + meta + ")";
        }
    }
    return detail;
}

std::string format_call_site_inline(const std::vector<SourceFrame>& stack)
{
    if (stack.empty())
    {
        return {};
    }
    std::string out = "called from ";
    bool first = true;
    for (auto it = stack.rbegin(); it != stack.rend(); ++it)
    {
        if (!first)
        {
            out += ", ";
        }
        first = false;
        out += it->file.empty() ? "line " + std::to_string(it->line) : it->file + ":" + std::to_string(it->line);
    }
    return out;
}

bool is_param_name(std::string_view name)
{
    return !name.empty() && std::isdigit(static_cast<unsigned char>(name.front())) == 0 &&
           std::all_of(name.begin(), name.end(), [](char c) { return reader::is_word_char(c); });
}

bool waits_for_manual(const SimulationConfig& config)
{
    return std::any_of(config.participants.begin(), config.participants.end(),
                       [](const ParticipantConfig& p) { return p.enabled && p.required && p.manual; });
}

bool registry_on_network(const SimulationConfig& config)
{
    return config.registry_uri && !is_loopback_registry_uri(*config.registry_uri);
}

std::string_view listen_variable_value(const SimulationConfig& config)
{
    return registry_on_network(config) ? "1" : "0";
}

std::optional<Finding> inherited_listen_variable(const SimulationConfig& config, const char* inherited)
{
    const std::string_view given = listen_variable_value(config);
    if (inherited == nullptr || given == inherited)
    {
        return std::nullopt;
    }
    const std::string name(kListenOnNetworkVariable);
    return Finding{Severity::Note, "listen-variable-ignored",
                   name + "=" + inherited + " in the environment of vehicle_sil_launch is not used: " +
                       (registry_on_network(config)
                            ? "registry_uri " + *config.registry_uri + " is not a loopback address, so run gives the participants it starts " +
                                  name + "=1 and they listen on every address"
                            : "the registry is on a loopback address, so run gives the participants it starts " + name +
                                  "=0 and they listen on the loopback address only; to let other computers join, write "
                                  "registry_uri with an address that they reach (e.g. silkit://0.0.0.0:8500)"),
                   0, "", ""};
}

namespace {

PeerRead read_peer_config_impl(std::string_view text, bool check_standard_arguments)
{
    PeerRead out;
    if (text.substr(0, 2) == "\xFF\xFE" || text.substr(0, 2) == "\xFE\xFF" || text.find('\0') != std::string_view::npos)
    {
        out.findings.push_back(Finding{Severity::Error, "encoding",
                                       "the file is not UTF-8 text (it looks like UTF-16, or has NUL bytes): save it as "
                                       "UTF-8",
                                       0, "", ""});
        return out;
    }
    const detail::YamlContractResult contract =
        detail::parse_yaml_contract(text, detail::YamlContractOptions{detail::YamlContractMode::Yaml});
    if (!contract.root || std::any_of(contract.errors.begin(), contract.errors.end(), is_fatal_contract_error))
    {
        for (const detail::YamlContractError& err : contract.errors)
        {
            std::string message = err.message;
            if (!contract.root && err.code == "yaml-syntax" && message.rfind("syntax error: ", 0) != 0)
            {
                message = "syntax error: " + message;
            }
            else if (!err.path.empty() && message.rfind(err.path, 0) != 0)
            {
                message = err.path + ": " + message;
            }
            out.findings.push_back(Finding{Severity::Error, err.code, std::move(message), err.location.line, "", "",
                                           err.detail, "", {}, err.location.column, err.path});
        }
        return out;
    }
    if (contract.empty)
    {
        out.findings.push_back(Finding{Severity::Error, "not-a-peer-definition",
                                       "the peer definition file is empty: write vehicle_sil_peer: " +
                                           std::to_string(kPeerFormat) + ", name and command (docs/simulation-config.md)",
                                       0, "", ""});
        return out;
    }
    reader::Reader reader(*contract.root, contract.errors, /*json_mode=*/false, out.findings);
    out.peer = reader.read_peer();
    if (check_standard_arguments && out.peer && !reader.check_standalone_peer_arguments(*out.peer))
    {
        out.peer.reset();
    }
    return out;
}

ConfigRead read_config_impl(std::string_view text, const EnabledOverrides& overrides, ConfigInputFormat format,
                            const PeerFileReader& read_peer, bool require_enabled_participant)
{
    ConfigRead out;
    if (text.substr(0, 2) == "\xFF\xFE" || text.substr(0, 2) == "\xFE\xFF" || text.find('\0') != std::string_view::npos)
    {
        out.findings.push_back(Finding{Severity::Error, "encoding",
                                       "the file is not UTF-8 text (it looks like UTF-16, or has NUL bytes): save it as "
                                       "UTF-8",
                                       0, "", ""});
        return out;
    }
    const detail::YamlContractMode mode = resolve_contract_mode(text, format);
    const detail::YamlContractResult contract = detail::parse_yaml_contract(text, detail::YamlContractOptions{mode});

    if (!contract.root || std::any_of(contract.errors.begin(), contract.errors.end(), is_fatal_contract_error))
    {
        for (const detail::YamlContractError& err : contract.errors)
        {
            std::string message = err.message;
            if (!contract.root && err.code == "yaml-syntax" && message.rfind("syntax error: ", 0) != 0)
            {
                message = "syntax error: " + message;
            }
            else if (!err.path.empty() && message.rfind(err.path, 0) != 0)
            {
                message = err.path + ": " + message;
            }
            out.findings.push_back(Finding{Severity::Error, err.code, std::move(message), err.location.line, "", "",
                                           err.detail, "", {}, err.location.column, err.path});
        }
        return out;
    }
    if (contract.empty)
    {
        out.findings.push_back(Finding{Severity::Error, "not-a-configuration",
                                       "the file is empty: write vehicle_sil_simulation: " +
                                           std::to_string(kSimulationFormat) +
                                           ", networks and participants (docs/simulation-config.md)",
                                       0, "", ""});
        return out;
    }
    reader::Reader reader(*contract.root, contract.errors, mode == detail::YamlContractMode::Json, out.findings,
                          read_peer);
    out.config = reader.read();
    out.command_parts_with_errors = reader.command_parts_with_errors();
    if (out.config)
    {
        const bool textHasErrors = std::any_of(out.findings.begin(), out.findings.end(),
                                               [](const Finding& f) { return f.severity == Severity::Error; });
        out.override_errors = reader::choose_variant(*out.config, overrides.variant, !textHasErrors);
        if (out.override_errors.empty())
        {
            out.override_errors = reader::apply_overrides(*out.config, overrides, !textHasErrors);
        }
        reader::note_unchecked_network_names(*out.config, out.findings);
        reader::note_unchecked_j1939_nodes(*out.config, out.findings);
        if (require_enabled_participant)
        {
            check_required(*out.config, out.findings);
        }
    }
    return out;
}

} // namespace

PeerRead read_peer_config(std::string_view text)
{
    return read_peer_config_impl(text, /*check_standard_arguments=*/false);
}

PeerRead read_standalone_peer_config(std::string_view text)
{
    return read_peer_config_impl(text, /*check_standard_arguments=*/true);
}

ParticipantConfig make_standalone_participant(const PeerConfig& peer, const PeerDocument& document)
{
    ParticipantConfig p;
    p.name = peer.name;
    p.command = peer.command;
    p.describe = true;
    p.required = false;
    p.enabled = true;
    p.left_out_by_variant = false;
    p.manual = false;
    p.role = ParticipantRole::Ecu;
    p.peer_file = document.file;
    p.peer_resolved_path = document.resolved_path;
    p.base_dir = document.base_dir;
    p.valid = !p.name.empty() && !p.command.empty();
    return p;
}

ConfigRead read_config(std::string_view text, const EnabledOverrides& overrides, ConfigInputFormat format,
                       const PeerFileReader& read_peer)
{
    return read_config_impl(text, overrides, format, read_peer, /*require_enabled_participant=*/true);
}

ConfigRead read_config_for_individual_start(std::string_view text, const EnabledOverrides& overrides,
                                            ConfigInputFormat format, const PeerFileReader& read_peer)
{
    return read_config_impl(text, overrides, format, read_peer, /*require_enabled_participant=*/false);
}

std::optional<Finding> executable_finding(const ParticipantConfig& participant, const std::filesystem::path& path,
                                          const std::filesystem::file_status& status)
{
    if (participant.command.empty())
    {
        return std::nullopt;
    }
    const std::string shown = process::shown_path(path);
    const std::string prefix = "participant '" + participant.name + "': the executable " + participant.command.front();
    std::string problem;
    const std::string& written = participant.command.front();
    const std::string extension = reader::lower(process::utf8_from_path(path.extension()));
    if (!std::filesystem::exists(status))
    {
        std::string hint;
        if (participant.command.size() == 1 && written.find(' ') != std::string::npos)
        {
            hint = "; if the text after a space is an argument, write the command as a list, e.g. command: [" +
                   written.substr(0, written.find(' ')) + ", ...]";
        }
        else if (written.find_first_of("/\\") == std::string::npos)
        {
            hint = "; it is not on PATH either";
        }
        const std::string baseDesc =
            participant.peer.empty()
                ? "the directory of the configuration file"
                : "the directory of the peer definition file '" + participant.peer + "'";
        problem = prefix + " does not exist (looked for " + shown +
                  "): build it, or correct the path (a relative path is from " + baseDesc + ")" + hint;
    }
    else if (extension == ".bat" || extension == ".cmd")
    {
        problem = prefix + " is a batch file (" + shown +
                  "), which runs through cmd.exe with other quoting rules: name the executable it starts";
    }
    else if (std::filesystem::is_directory(status))
    {
        problem = prefix + " is a directory (" + shown + "): name the executable file in it";
    }
#ifndef _WIN32
    else if ((status.permissions() & (std::filesystem::perms::owner_exec | std::filesystem::perms::group_exec |
                                      std::filesystem::perms::others_exec)) == std::filesystem::perms::none)
    {
        problem = prefix + " is not executable (" + shown + "): make it executable (chmod +x), or name the right file";
    }
#endif
    if (problem.empty())
    {
        return std::nullopt;
    }
    return Finding{Severity::Error, "executable", problem, participant.command_line, participant.name, ""};
}

bool parse_speed(std::string_view text, std::optional<double>& speed)
{
    if (text == "max")
    {
        speed.reset();
        return true;
    }
    // A plain decimal number: digits, at most one '.', an exponent; no sign, no "inf" or "nan".
    const bool plain = !text.empty() && std::all_of(text.begin(), text.end(), [](char c) {
        return std::isdigit(static_cast<unsigned char>(c)) != 0 || c == '.' || c == 'e' || c == 'E' || c == '-' || c == '+';
    }) && std::isdigit(static_cast<unsigned char>(text.front())) != 0;
    double value = 0;
    const auto [ptr, ec] = std::from_chars(text.data(), text.data() + text.size(), value);
    if (!plain || ec != std::errc{} || ptr != text.data() + text.size() || !std::isfinite(value) || value < kMinSpeed ||
        value > kMaxSpeed)
    {
        return false;
    }
    speed = value;
    return true;
}

std::string speed_text(const std::optional<double>& speed)
{
    if (!speed)
    {
        return "max";
    }
    std::array<char, 32> buffer{};
    const auto result = std::to_chars(buffer.data(), buffer.data() + buffer.size(), *speed);
    return std::string(buffer.data(), result.ptr);
}

} // namespace vehicle_sil::config
