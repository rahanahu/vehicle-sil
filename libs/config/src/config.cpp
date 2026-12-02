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
#include <cstdio>
#include <map>
#include <optional>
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

std::optional<SimulationConfig> Reader::read()
{
    const ryml::id_type root = doc().root();
    if (root == ryml::NONE || !tree().is_map(root))
    {
        unreadable("not-a-configuration", root == ryml::NONE ? 0 : doc().line(root),
                   "the file is not a configuration: it must be a mapping with vehicle_sil_simulation: 2, networks "
                   "and participants (docs/simulation-config.md)");
        return std::nullopt;
    }
    // Anchors and aliases are not read as YAML means them (an alias would stay "*name"):
    // refused, so that no value is taken that the file does not say.
    std::vector<std::size_t> refs;
    find_references(root, refs);
    if (!refs.empty())
    {
        findings_.clear();
        for (const std::size_t line : refs)
        {
            error("unsupported-yaml", line,
                  "anchors and aliases (&name, *name, <<) are not read: write the values out (a value that "
                  "starts with * or & must be in quotes)");
        }
        return std::nullopt;
    }
    SimulationConfig config;
    if (const ryml::id_type second = doc().second_document(); second != ryml::NONE)
    {
        error("unsupported-yaml", doc().line(second),
              "a second document (after ---): a file has one configuration; only the first is read, so remove the "
              "others or put them in files of their own");
    }
    bool hasVersion = false;
    bool hasScenarioVersion = false;
    bool hasScenarioTemplateVersion = false;
    bool hasNetworks = false;
    bool hasParticipants = false;
    std::size_t participantsLine = 0;
    ryml::id_type variantsNode = ryml::NONE;
    std::map<std::string, std::size_t> seen;
    for (auto child = tree().first_child(root); child != ryml::NONE; child = tree().next_sibling(child))
    {
        const std::string key = detail::to_string(tree().key(child));
        if (!first_occurrence(seen, key, child, ""))
        {
            note_command_part(key, findings_.size() - 1); // the error duplicate-key: which one is meant is not known
            continue;
        }
        if (key == "variants")
        {
            variantsNode = child; // read after the participants it changes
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
            std::int64_t version = 0;
            if (plain_integer(child, version) && version != kSimulationFormat)
            {
                unreadable("format-version", doc().line(child),
                           "vehicle_sil_simulation is " + std::to_string(version) +
                               ", but this vehicle_sil_launch reads format " + std::to_string(kSimulationFormat) +
                               " only: use the vehicle-sil that the file was written for");
                return std::nullopt;
            }
            if (!plain_integer(child, version))
            {
                error("format-version", doc().line(child),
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
                note("registry-on-network", doc().line(child),
                     "registry_uri " + *config.registry_uri +
                         " is not a loopback address: the registry and the participants listen on the network, where "
                         "anyone who reaches this computer can join the simulation (SIL Kit does not authenticate); run "
                         "gives the participants it starts " + std::string(kListenOnNetworkVariable) +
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
            participantsLine = doc().line(child);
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
            unknown_key(child, key, "", kTopKeys);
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
    if (variantsNode != ryml::NONE)
    {
        const std::size_t before = findings_.size();
        read_variants(variantsNode, config);
        note_command_part("variants", before);
    }
    check_network_names(config);
    check_j1939_nodes(config);
    return config;
}

void Reader::note(std::string code, std::size_t line, std::string message, std::string participant)
{
    add(Severity::Note, std::move(code), line, std::move(message), std::move(participant));
}

void Reader::unreadable(std::string code, std::size_t line, std::string message)
{
    findings_.clear();
    error(std::move(code), line, std::move(message));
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
    add(f.severity, f.code, f.line, prefix + f.message, f.participant, f.network);
}

void Reader::note_command_part(const std::string& key, std::size_t before)
{
    if (std::find(std::begin(kCommandParts), std::end(kCommandParts), key) != std::end(kCommandParts) &&
        any_error_since(before) &&
        std::find(command_parts_with_errors_.begin(), command_parts_with_errors_.end(), key) ==
            command_parts_with_errors_.end())
    {
        command_parts_with_errors_.push_back(key);
    }
}

std::optional<std::int64_t> Reader::millis(ryml::id_type node, const std::string& prefix, const std::string& key,
                                           const std::string& meaning, const std::string& participant)
{
    std::int64_t value = 0;
    if (!plain_integer(node, value))
    {
        const bool quoted = is_scalar(node) && tree().is_val_quoted(node);
        const std::string text = is_scalar(node) ? detail::to_string(tree().val(node)) : std::string{};
        const bool digits = !quoted && !text.empty() && std::all_of(text.begin() + (text[0] == '-' ? 1 : 0), text.end(), [](char c) {
            return std::isdigit(static_cast<unsigned char>(c)) != 0;
        }) && text != "-";
        if (digits) // only too many digits for an integer
        {
            error("value", doc().line(node),
                  prefix + key + " is " + text + ", but it must be from 1 to " + std::to_string(kMaxMillis) + " (" +
                      meaning + ")",
                  participant);
            return std::nullopt;
        }
        error("value", doc().line(node),
              prefix + key + " must be a whole number (" + meaning + "), not " + shown_value(node) +
                  (quoted ? ": write the number without quotes" : ""),
              participant);
        return std::nullopt;
    }
    if (value < 1 || value > kMaxMillis)
    {
        error("value", doc().line(node),
              prefix + key + " is " + std::to_string(value) + ", but it must be from 1 to " +
                  std::to_string(kMaxMillis) + " (" + meaning + ")",
              participant);
        return std::nullopt;
    }
    return value;
}

std::optional<bool> Reader::boolean(ryml::id_type node, const std::string& prefix, const std::string& key,
                                    const std::string& participant)
{
    if (is_scalar(node) && !tree().is_val_quoted(node))
    {
        const std::string text = detail::to_string(tree().val(node));
        if (text == "true" || text == "True" || text == "TRUE")
        {
            return true;
        }
        if (text == "false" || text == "False" || text == "FALSE")
        {
            return false;
        }
    }
    error("value", doc().line(node), prefix + key + " must be true or false, not " + shown_value(node), participant);
    return std::nullopt;
}

std::optional<std::string> Reader::registry_uri(ryml::id_type node)
{
    const std::string text = is_scalar(node) && !is_null(node) ? detail::to_string(tree().val(node)) : std::string{};
    const std::string scheme = "silkit://";
    const auto colon = text.rfind(':');
    std::int64_t port = -1;
    // Digits only, as the schema says: from_chars would take "-0" for 0.
    const bool hasPort = colon != std::string::npos && colon > scheme.size() && colon + 1 < text.size() &&
                         std::all_of(text.begin() + static_cast<std::ptrdiff_t>(colon) + 1, text.end(),
                                     [](char c) { return c >= '0' && c <= '9'; }) &&
                         std::from_chars(text.data() + colon + 1, text.data() + text.size(), port).ptr ==
                             text.data() + text.size();
    const bool plain = std::none_of(text.begin(), text.end(), [](char c) {
        return static_cast<unsigned char>(c) <= 0x20 || c == 0x7F;
    });
    if (text.rfind(scheme, 0) != 0 || !hasPort || port < 0 || port > 65535 || !plain)
    {
        error("value", doc().line(node),
              "registry_uri must be where the registry of the simulation listens, silkit://<host>:<port> with a port "
              "from 0 to 65535 (e.g. silkit://127.0.0.1:8500, or silkit://0.0.0.0:8500 for other computers too; port "
              "0: a free port, chosen when the run starts), not " +
                  shown_value(node) + "; leave registry_uri out for a free port on 127.0.0.1");
        return std::nullopt;
    }
    return text;
}

std::optional<std::string> Reader::name(ryml::id_type node, const std::string& prefix, const std::string& what,
                                        const std::string& participant)
{
    if (!is_scalar(node) || is_null(node) || tree().val(node).empty())
    {
        error("value", doc().line(node), prefix + "name must be the " + what + "'s name, not " + shown_value(node),
              participant);
        return std::nullopt;
    }
    const std::string text = detail::to_string(tree().val(node));
    const auto control = std::find_if(text.begin(), text.end(), [](char c) {
        return static_cast<unsigned char>(c) < 0x20 || c == 0x7F;
    });
    if (control != text.end() || !vehicle_sil::detail::is_utf8(text))
    {
        char code[8];
        std::snprintf(code, sizeof(code), "%02X", control != text.end() ? static_cast<unsigned char>(*control) : 0);
        error("value", doc().line(node),
              prefix + "the " + what + "'s name must be text on one line" +
                  (control != text.end() ? std::string(" (it has the control character U+00") + code + ")"
                                         : std::string(" (it is not UTF-8)")) +
                  ": write the name without it",
              participant);
        return std::nullopt;
    }
    return text;
}

std::optional<std::uint32_t> Reader::whole_number(ryml::id_type node, std::uint32_t max) const
{
    if (!is_scalar(node) || tree().is_val_quoted(node) || is_null(node))
    {
        return std::nullopt;
    }
    std::string text = detail::to_string(tree().val(node));
    if (text.size() > 1 && (text[1] == 'X' || text[1] == 'O'))
    {
        return std::nullopt;
    }
    if (text.size() > 2 && text[0] == '0' && text[1] == 'o')
    {
        std::uint64_t octal = 0;
        const char* end = text.data() + text.size();
        const auto [ptr, ec] = std::from_chars(text.data() + 2, end, octal, 8);
        return ec == std::errc{} && ptr == end && octal <= max ? std::optional(static_cast<std::uint32_t>(octal))
                                                               : std::nullopt;
    }
    if (text.size() > 1 && text[0] == '+')
    {
        if (!std::all_of(text.begin() + 1, text.end(), [](char c) { return std::isdigit(static_cast<unsigned char>(c)) != 0; }))
        {
            return std::nullopt; // +0x10 is a text in YAML
        }
        text.erase(0, 1);
    }
    std::int64_t value = 0;
    if (read_integer(text, value))
    {
        return value >= 0 && value <= static_cast<std::int64_t>(max) ? std::optional(static_cast<std::uint32_t>(value))
                                                                     : std::nullopt;
    }
    const Hex hex = read_hex(text);
    if (hex.kind == Hex::Kind::Read && hex.magnitude <= max)
    {
        return static_cast<std::uint32_t>(hex.magnitude);
    }
    return std::nullopt;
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

} // namespace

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

ConfigRead read_config(std::string_view text, const EnabledOverrides& overrides)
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
    try
    {
        const detail::YamlDocument doc(text);
        if (doc.empty())
        {
            out.findings.push_back(Finding{Severity::Error, "not-a-configuration",
                                           "the file is empty: write vehicle_sil_simulation: 2, networks and participants "
                                           "(docs/simulation-config.md)",
                                           0, "", ""});
            return out;
        }
        reader::Reader reader(doc, out.findings);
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
            check_required(*out.config, out.findings);
        }
    }
    catch (const detail::YamlSyntaxError& e)
    {
        out.findings.push_back(Finding{Severity::Error, "syntax", "syntax error: " + e.message(), e.line(), "", "",
                                       e.context()});
    }
    return out;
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
        problem = prefix + " does not exist (looked for " + shown +
                  "): build it, or correct the path (a relative path is from the directory of the configuration file)" + hint;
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
