// SPDX-License-Identifier: MIT
#include "vehicle_sil/launch/command_input.hpp"

#include "vehicle_sil/config/detail/yaml_reader.hpp"
#include "vehicle_sil/config/detail/yaml_tree.hpp"

#include "vehicle_sil/config/config.hpp"
#include "vehicle_sil/control/wire.hpp"
#include "vehicle_sil/ecu/describe.hpp"
#include "vehicle_sil/runner/control_rules.hpp"

#include <algorithm>
#include <charconv>
#include <cmath>
#include <cstdint>
#include <limits>
#include <map>
#include <set>
#include <span>
#include <string>
#include <system_error>
#include <utility>
#include <vector>

namespace vehicle_sil::launch {

namespace {

bool whole_number(std::string_view text, std::int64_t& value)
{
    if (text.empty())
    {
        return false;
    }
    const char* const end = text.data() + text.size();
    const auto parsed = std::from_chars(text.data(), end, value);
    return parsed.ec == std::errc{} && parsed.ptr == end;
}

bool is_single_line_utf8(std::string_view text) noexcept
{
    const bool has_control = std::any_of(text.begin(), text.end(), [](char c) {
        const auto byte = static_cast<unsigned char>(c);
        return byte < 0x20u || byte == 0x7Fu;
    });
    return !has_control && vehicle_sil::detail::is_utf8(text);
}

bool parse_json_input_value(std::string_view raw, control::Value& out)
{
    if (raw == "true")
    {
        out = true;
        return true;
    }
    if (raw == "false")
    {
        out = false;
        return true;
    }
    if (raw.empty())
    {
        return false;
    }
    std::size_t i = 0;
    if (raw[i] == '-')
    {
        ++i;
        if (i == raw.size())
        {
            return false;
        }
    }
    const auto is_digit = [](char c) { return c >= '0' && c <= '9'; };
    if (raw[i] == '0')
    {
        ++i;
        if (i < raw.size() && is_digit(raw[i]))
        {
            return false;
        }
    }
    else if (raw[i] >= '1' && raw[i] <= '9')
    {
        while (i < raw.size() && is_digit(raw[i]))
        {
            ++i;
        }
    }
    else
    {
        return false;
    }
    bool is_float = false;
    if (i < raw.size() && raw[i] == '.')
    {
        is_float = true;
        ++i;
        if (i == raw.size() || !is_digit(raw[i]))
        {
            return false;
        }
        while (i < raw.size() && is_digit(raw[i]))
        {
            ++i;
        }
    }
    if (i < raw.size() && (raw[i] == 'e' || raw[i] == 'E'))
    {
        is_float = true;
        ++i;
        if (i < raw.size() && (raw[i] == '+' || raw[i] == '-'))
        {
            ++i;
        }
        if (i == raw.size() || !is_digit(raw[i]))
        {
            return false;
        }
        while (i < raw.size() && is_digit(raw[i]))
        {
            ++i;
        }
    }
    if (i != raw.size())
    {
        return false;
    }
    // Integer literals are accepted only in the exact signed 64-bit range;
    // decimal/exponent literals parse as finite double (existing double contract, validated downstream).
    if (!is_float)
    {
        std::int64_t iv = 0;
        if (whole_number(raw, iv))
        {
            out = iv;
            return true;
        }
        return false;
    }
    const char* const begin = raw.data();
    const char* const end = raw.data() + raw.size();
    double dv = 0.0;
    const auto [ptr, ec] = std::from_chars(begin, end, dv);
    if (ec == std::errc{} && ptr == end && std::isfinite(dv))
    {
        out = dv;
        return true;
    }
    return false;
}

std::span<const std::string_view> allowed_keys(std::string_view name, bool single_run)
{
    if (single_run)
    {
        static constexpr std::string_view kPlain[] = {"command", "id"};
        static constexpr std::string_view kStep[] = {"command", "id", "ms", "if_time_epoch"};
        static constexpr std::string_view kRunUntil[] = {"command", "id", "at_ms", "if_time_epoch"};
        static constexpr std::string_view kSpeed[] = {"command", "id", "value"};
        static constexpr std::string_view kRunScenario[] = {"command", "id",     "scenario",   "yaml",
                                                            "case",    "params", "cli_params", "files_beside"};
        if (name == "stop" || name == "pause" || name == "resume") return kPlain;
        if (name == "step") return kStep;
        if (name == "run_until") return kRunUntil;
        if (name == "speed") return kSpeed;
        if (name == "run_scenario") return kRunScenario;
        return {};
    }
    static constexpr std::string_view kRun[] = {"command",  "id",   "request",       "intent",
                                                "timeline", "peer", "initial_inputs", "gui_operator"};
    static constexpr std::string_view kPrepare[] = {"command", "id", "variant", "disable", "enable", "manual"};
    static constexpr std::string_view kStatus[] = {"command", "id"};
    static constexpr std::string_view kStop[] = {"command", "id", "run", "force"};
    static constexpr std::string_view kTimePlain[] = {"command", "id", "run"};
    static constexpr std::string_view kStep[] = {"command", "id", "run", "ms", "if_time_epoch"};
    static constexpr std::string_view kRunUntil[] = {"command", "id", "run", "at_ms", "if_time_epoch"};
    static constexpr std::string_view kSpeed[] = {"command", "id", "run", "value"};
    static constexpr std::string_view kRunScenario[] = {"command", "id",   "run",    "scenario",    "yaml",
                                                        "case",    "params", "cli_params", "files_beside"};
    if (name == "run") return kRun;
    if (name == "prepare") return kPrepare;
    if (name == "status") return kStatus;
    if (name == "stop") return kStop;
    if (name == "pause" || name == "resume") return kTimePlain;
    if (name == "step") return kStep;
    if (name == "run_until") return kRunUntil;
    if (name == "speed") return kSpeed;
    if (name == "run_scenario") return kRunScenario;
    return {};
}

class CommandParamsReader final : public config::detail::YamlReader
{
public:
    CommandParamsReader(const config::detail::YamlDocument& doc, std::vector<config::Finding>& findings) :
      YamlReader(doc, findings)
    {
    }

    std::vector<config::ParamValue> read_typed_params(ryml::id_type node)
    {
        std::vector<config::ParamValue> out = read_params(node, "run_scenario: ", config::ParamSource::CommandLine);
        for (config::ParamValue& p : out)
        {
            p.line = 0;
        }
        return out;
    }

    std::vector<config::ParamValue> read_cli_params(ryml::id_type node)
    {
        std::vector<config::ParamValue> out;
        if (!tree().is_map(node))
        {
            error("value", doc().line(node),
                  "run_scenario: cli_params must be a mapping of parameter names to string values, not " +
                      shown_value(node));
            return out;
        }
        std::map<std::string, std::size_t> seen;
        for (auto child = tree().first_child(node); child != ryml::NONE; child = tree().next_sibling(child))
        {
            config::ParamValue param;
            param.name = config::detail::to_string(tree().key(child));
            param.source = config::ParamSource::CommandLine;
            param.line = 0;
            param.from_cli = true;
            if (!first_occurrence(seen, param.name, child, "run_scenario: cli_params: "))
            {
                continue;
            }
            if (!config::is_param_name(param.name))
            {
                error("value", doc().line(child),
                      "run_scenario: cli_params: '" + param.name +
                          "' cannot be a parameter's name: use letters, digits and _ (not a digit first)");
                continue;
            }
            if (!is_scalar(child) || is_null(child) || !tree().is_val_quoted(child))
            {
                error("value", doc().line(child),
                      "run_scenario: cli_params: " + param.name + " must be a string, not " + shown_value(child));
                continue;
            }
            param.text = config::detail::to_string(tree().val(child));
            param.quoted = false;
            if (param.text.find("${") != std::string::npos)
            {
                error("value", doc().line(child),
                      "run_scenario: cli_params: " + param.name +
                          " cannot use another parameter (${...}): write the value out");
                continue;
            }
            out.push_back(std::move(param));
        }
        return out;
    }
};

std::string normalize_json_key(ryml::csubstr raw)
{
    if (raw.str == nullptr || raw.len == 0)
    {
        return {};
    }
    const std::string_view s(raw.str, raw.len);
    // rapidyaml decodes each \uXXXX half of a UTF-16 surrogate pair separately into 3-byte CESU-8
    // (0xED 0xA0..0xAF 0x80..0xBF followed by 0xED 0xB0..0xBF 0x80..0xBF). Combine valid pairs into
    // canonical 4-byte UTF-8 so escaped and literal supplementary-plane keys compare equal.
    if (s.find('\xED') == std::string_view::npos)
    {
        return std::string(s);
    }
    std::string out;
    out.reserve(s.size());
    for (std::size_t i = 0; i < s.size();)
    {
        if (i + 6 <= s.size())
        {
            const auto b0 = static_cast<unsigned char>(s[i]);
            const auto b1 = static_cast<unsigned char>(s[i + 1]);
            const auto b2 = static_cast<unsigned char>(s[i + 2]);
            const auto b3 = static_cast<unsigned char>(s[i + 3]);
            const auto b4 = static_cast<unsigned char>(s[i + 4]);
            const auto b5 = static_cast<unsigned char>(s[i + 5]);
            if (b0 == 0xEDu && b1 >= 0xA0u && b1 <= 0xAFu && (b2 & 0xC0u) == 0x80u &&
                b3 == 0xEDu && b4 >= 0xB0u && b4 <= 0xBFu && (b5 & 0xC0u) == 0x80u)
            {
                const std::uint32_t high = 0xD800u | (static_cast<std::uint32_t>(b1 & 0x0Fu) << 6) |
                                           static_cast<std::uint32_t>(b2 & 0x3Fu);
                const std::uint32_t low = 0xDC00u | (static_cast<std::uint32_t>(b4 & 0x0Fu) << 6) |
                                          static_cast<std::uint32_t>(b5 & 0x3Fu);
                const std::uint32_t cp = 0x10000u + ((high - 0xD800u) << 10) + (low - 0xDC00u);
                out.push_back(static_cast<char>(0xF0u | (cp >> 18)));
                out.push_back(static_cast<char>(0x80u | ((cp >> 12) & 0x3Fu)));
                out.push_back(static_cast<char>(0x80u | ((cp >> 6) & 0x3Fu)));
                out.push_back(static_cast<char>(0x80u | (cp & 0x3Fu)));
                i += 6;
                continue;
            }
        }
        out.push_back(s[i]);
        ++i;
    }
    return out;
}

std::string shown_key(std::string_view key)
{
    if (key.size() <= 64)
    {
        return std::string(key);
    }
    std::size_t cut = 64;
    while (cut > 0 && (static_cast<unsigned char>(key[cut]) & 0xC0U) == 0x80U)
    {
        --cut;
    }
    return std::string(key.substr(0, cut)) + "...";
}

std::optional<std::string> find_nested_duplicate_key(const ryml::Tree& tree, ryml::id_type root)
{
    std::vector<ryml::id_type> worklist;
    const auto push_container_children = [&](ryml::id_type parent) {
        std::vector<ryml::id_type> children;
        for (auto child = tree.first_child(parent); child != ryml::NONE; child = tree.next_sibling(child))
        {
            if (tree.is_container(child))
            {
                children.push_back(child);
            }
        }
        for (auto it = children.rbegin(); it != children.rend(); ++it)
        {
            worklist.push_back(*it);
        }
    };
    push_container_children(root);
    while (!worklist.empty())
    {
        const ryml::id_type cur = worklist.back();
        worklist.pop_back();
        if (tree.is_map(cur))
        {
            std::set<std::string> seen;
            for (auto child = tree.first_child(cur); child != ryml::NONE; child = tree.next_sibling(child))
            {
                const std::string key = normalize_json_key(tree.key(child));
                if (!seen.insert(key).second)
                {
                    return key;
                }
            }
        }
        push_container_children(cur);
    }
    return std::nullopt;
}

std::string quoted_key_list(std::span<const std::string_view> keys)
{
    std::string out;
    for (const std::string_view key : keys)
    {
        if (!out.empty())
        {
            out += ", ";
        }
        out += '"';
        out += key;
        out += '"';
    }
    return out;
}

std::optional<ServeCommand> parse(std::string_view line, bool single_run)
{
    if (!line.empty() && line.back() == '\r')
    {
        line.remove_suffix(1);
    }
    const auto first = line.find_first_not_of(" \t");
    if (first == std::string_view::npos)
    {
        return std::nullopt;
    }
    ServeCommand serve;
    runner::Command& out = serve.command;
    const std::string kExpected = "write one JSON object per line, such as {\"command\":\"stop\"}";
    if (line[first] != '{')
    {
        out.message = "the line is not a JSON object: " + kExpected;
        out.reason = runner::reason::kInvalidCommand;
        return serve;
    }
    try
    {
        const config::detail::YamlDocument doc(line);
        const ryml::Tree& tree = doc.tree();
        const auto root = doc.root();
        if (root == ryml::NONE || !tree.is_map(root))
        {
            out.message = "the line is not a JSON object: " + kExpected;
            out.reason = runner::reason::kInvalidCommand;
            return serve;
        }
        std::set<std::string> top_seen;
        std::set<std::string> top_duplicates;
        std::optional<std::string> first_top_duplicate;
        for (auto child = tree.first_child(root); child != ryml::NONE; child = tree.next_sibling(child))
        {
            const std::string key = normalize_json_key(tree.key(child));
            if (!top_seen.insert(key).second)
            {
                if (!first_top_duplicate)
                {
                    first_top_duplicate = key;
                }
                top_duplicates.insert(key);
            }
        }
        const auto scalar = [&](const char* key) -> std::optional<std::pair<std::string, bool>> {
            const auto n = tree.find_child(root, ryml::to_csubstr(key));
            if (n == ryml::NONE || !tree.has_val(n) || tree.is_container(n))
            {
                return std::nullopt;
            }
            return std::pair{config::detail::to_string(tree.val(n)), tree.is_val_quoted(n)};
        };
        const auto text = [&](const char* key, std::string& value, bool& given) {
            given = tree.find_child(root, ryml::to_csubstr(key)) != ryml::NONE;
            if (!given)
            {
                return true;
            }
            const auto got = scalar(key);
            if (!got || !got->second || got->first.empty())
            {
                return false;
            }
            value = got->first;
            return true;
        };
        const auto read_valid_id = [&]() -> std::optional<std::int64_t> {
            const auto id = scalar("id");
            std::int64_t value = 0;
            if (!id || id->second || id->first.empty() || !whole_number(id->first, value) ||
                value < 0 || value > runner::kMaxCommandId)
            {
                return std::nullopt;
            }
            return value;
        };
        if (top_duplicates.contains("command"))
        {
            if (!single_run && !top_duplicates.contains("run"))
            {
                std::string run;
                bool given = false;
                if (text("run", run, given) && given)
                {
                    serve.run = std::move(run);
                }
            }
            if (!top_duplicates.contains("id"))
            {
                out.id = read_valid_id();
            }
            out.message = "duplicate key \"command\": each key may appear only once: " + kExpected;
            out.reason = runner::reason::kInvalidCommand;
            return serve;
        }
        const auto node = tree.find_child(root, ryml::csubstr("command", 7));
        if (node == ryml::NONE || !tree.has_val(node) || tree.is_container(node) || !tree.is_val_quoted(node))
        {
            out.message = std::string(node == ryml::NONE ? "the object has no \"command\"" : "\"command\" is not a string") +
                          ": " + kExpected;
            out.reason = runner::reason::kInvalidCommand;
            return serve;
        }
        out.name = config::detail::to_string(tree.val(node));
        const std::span<const std::string_view> allowed = allowed_keys(*out.name, single_run);
        const bool allows_run =
            !single_run &&
            (allowed.empty() || std::find(allowed.begin(), allowed.end(), "run") != allowed.end());
        if (allows_run && !top_duplicates.contains("run"))
        {
            // The run it is for, before anything else: a refusal of it says the run too.
            std::string run;
            bool given = false;
            if (!text("run", run, given))
            {
                if (!first_top_duplicate)
                {
                    out.message = "\"run\" must be the ID of the run the command is for, as a string, as the event run_start "
                                  "gave it, such as {\"command\":\"stop\",\"run\":\"<run ID>\"}";
                    out.reason = runner::reason::kInvalidArgument;
                    return serve;
                }
            }
            else if (given)
            {
                serve.run = std::move(run);
            }
        }
        // The sender's number, before the arguments: a refusal for them says it too.
        if (!top_duplicates.contains("id") && tree.find_child(root, ryml::csubstr("id", 2)) != ryml::NONE)
        {
            const std::optional<std::int64_t> id = read_valid_id();
            if (!id)
            {
                if (!first_top_duplicate)
                {
                    out.message = "\"id\" must be a whole number from 0 to " + std::to_string(runner::kMaxCommandId) +
                                  " (the sender's number for the command, written back in its command event), such as "
                                  "{\"command\":\"pause\",\"id\":1}; leave it out if no answer is looked for";
                    out.reason = runner::reason::kInvalidArgument;
                    return serve;
                }
            }
            else
            {
                out.id = *id;
            }
        }
        if (first_top_duplicate)
        {
            out.message = shown_key(*out.name) + ": duplicate key \"" + shown_key(*first_top_duplicate) +
                          "\": each key may appear only once";
            out.reason = runner::reason::kInvalidArgument;
            return serve;
        }
        if (const auto nested_dup = find_nested_duplicate_key(tree, root))
        {
            out.message = shown_key(*out.name) + ": duplicate key \"" + shown_key(*nested_dup) +
                          "\": each key may appear only once";
            out.reason = runner::reason::kInvalidArgument;
            return serve;
        }
        if (allowed.empty())
        {
            // The name as far as it is worth showing.
            out.message = "unknown command '" + shown_key(*out.name) + "': the commands are " +
                          (!single_run ? "run, prepare, status, " : "") +
                          "stop, pause, resume, step, run_until, speed and run_scenario";
            out.reason = runner::reason::kUnknownCommand;
            return serve;
        }
        for (auto child = tree.first_child(root); child != ryml::NONE; child = tree.next_sibling(child))
        {
            const std::string key = normalize_json_key(tree.key(child));
            if (std::find(allowed.begin(), allowed.end(), key) == allowed.end())
            {
                out.message = *out.name + ": unknown key \"" + shown_key(key) + "\": allowed keys are " + quoted_key_list(allowed);
                out.reason = runner::reason::kInvalidArgument;
                return serve;
            }
        }
        if (*out.name == "run")
        {
            bool request_given = false;
            bool timeline_given = false;
            bool operator_given = false;
            if (!text("gui_operator", serve.gui_operator, operator_given) ||
                (operator_given && (!is_single_line_utf8(serve.gui_operator) ||
                                    serve.gui_operator.find(' ') != std::string::npos)))
            {
                out.message = "run: \"gui_operator\" must be a non-empty Operator name without whitespace";
                out.reason = runner::reason::kInvalidArgument;
                return serve;
            }
            if (!text("request", serve.request, request_given))
            {
                out.message = "run: \"request\" must be the path of a file as a string, such as "
                              "{\"command\":\"run\",\"request\":\"bench.json\",\"timeline\":\"timeline.json\"}; leave it out "
                              "for none";
                out.reason = runner::reason::kInvalidArgument;
                return serve;
            }
            if (!text("timeline", serve.timeline, timeline_given))
            {
                out.message = "run: \"timeline\" must be the path of a file as a string, such as "
                              "{\"command\":\"run\",\"request\":\"bench.json\",\"timeline\":\"timeline.json\"}; leave it out "
                              "for none";
                out.reason = runner::reason::kInvalidArgument;
                return serve;
            }
            const auto intent_node = tree.find_child(root, ryml::csubstr("intent", 6));
            if (intent_node != ryml::NONE)
            {
                if (request_given)
                {
                    out.message = "run: cannot give both \"request\" and \"intent\"; choose one";
                    out.reason = runner::reason::kInvalidArgument;
                    return serve;
                }
                if (!tree.is_map(intent_node))
                {
                    out.message = "run: \"intent\" must be a JSON object with run request fields; leave it out for none";
                    out.reason = runner::reason::kInvalidArgument;
                    return serve;
                }
                std::string emitted = ryml::emitrs_json<std::string>(tree, intent_node);
                if (const auto brace = emitted.find('{'); brace != std::string::npos)
                {
                    emitted.erase(0, brace);
                }
                serve.intent_json = std::move(emitted);
            }
            std::optional<std::string> parsed_peer;
            const auto peer_node = tree.find_child(root, ryml::csubstr("peer", 4));
            if (peer_node != ryml::NONE)
            {
                if (!tree.has_val(peer_node) || tree.is_container(peer_node) || !tree.is_val_quoted(peer_node))
                {
                    out.message =
                        "run: \"peer\" must be a non-empty participant name string; leave it out for a normal run";
                    out.reason = runner::reason::kInvalidArgument;
                    return serve;
                }
                std::string peer_name = normalize_json_key(tree.val(peer_node));
                if (peer_name.empty())
                {
                    out.message =
                        "run: \"peer\" must be a non-empty participant name string; leave it out for a normal run";
                    out.reason = runner::reason::kInvalidArgument;
                    return serve;
                }
                if (peer_name.size() > control::wire::kMaxNameBytes)
                {
                    out.message =
                        "run: \"peer\" exceeds " + std::to_string(control::wire::kMaxNameBytes) + " bytes";
                    out.reason = runner::reason::kInvalidArgument;
                    return serve;
                }
                if (!is_single_line_utf8(peer_name))
                {
                    out.message = "run: \"peer\" must be UTF-8 text on one line without control characters";
                    out.reason = runner::reason::kInvalidArgument;
                    return serve;
                }
                parsed_peer = std::move(peer_name);
            }
            std::vector<control::Write> parsed_inputs;
            const auto inputs_node = tree.find_child(root, ryml::csubstr("initial_inputs", 14));
            if (inputs_node != ryml::NONE)
            {
                if (!parsed_peer.has_value())
                {
                    out.message = "run: \"initial_inputs\" requires \"peer\"";
                    out.reason = runner::reason::kInvalidArgument;
                    return serve;
                }
                if (!tree.is_map(inputs_node))
                {
                    out.message =
                        "run: \"initial_inputs\" must be a JSON object mapping variable names to boolean or number "
                        "values";
                    out.reason = runner::reason::kInvalidArgument;
                    return serve;
                }
                for (auto child = tree.first_child(inputs_node); child != ryml::NONE; child = tree.next_sibling(child))
                {
                    if (parsed_inputs.size() >= kMaxInitialInputs)
                    {
                        out.message = "run: \"initial_inputs\" supports at most " +
                                      std::to_string(kMaxInitialInputs) + " entries";
                        out.reason = runner::reason::kInvalidArgument;
                        return serve;
                    }
                    std::string var_name = normalize_json_key(tree.key(child));
                    if (var_name.empty())
                    {
                        out.message = "run: \"initial_inputs\" variable name must not be empty";
                        out.reason = runner::reason::kInvalidArgument;
                        return serve;
                    }
                    if (var_name.size() > control::wire::kMaxNameBytes)
                    {
                        out.message = "run: \"initial_inputs\" variable name exceeds " +
                                      std::to_string(control::wire::kMaxNameBytes) + " bytes";
                        out.reason = runner::reason::kInvalidArgument;
                        return serve;
                    }
                    if (!is_single_line_utf8(var_name))
                    {
                        out.message = "run: \"initial_inputs\" variable name must be UTF-8 text on one line without "
                                      "control characters";
                        out.reason = runner::reason::kInvalidArgument;
                        return serve;
                    }
                    if (!tree.has_val(child) || tree.is_container(child) || tree.is_val_quoted(child) ||
                        tree.val_is_null(child))
                    {
                        out.message = "run: \"initial_inputs\" value for \"" + shown_key(var_name) +
                                      "\" must be a JSON boolean or finite number";
                        out.reason = runner::reason::kInvalidArgument;
                        return serve;
                    }
                    control::Value value;
                    const std::string raw = config::detail::to_string(tree.val(child));
                    if (!parse_json_input_value(raw, value))
                    {
                        out.message = "run: \"initial_inputs\" value for \"" + shown_key(var_name) +
                                      "\" must be a JSON boolean or finite number";
                        out.reason = runner::reason::kInvalidArgument;
                        return serve;
                    }
                    parsed_inputs.push_back(control::Write{std::move(var_name), std::move(value)});
                }
            }
            serve.peer = std::move(parsed_peer);
            serve.initial_inputs = std::move(parsed_inputs);
        }
        else if (*out.name == "prepare")
        {
            std::string variant;
            bool variant_given = false;
            if (!text("variant", variant, variant_given))
            {
                out.message =
                    "prepare: \"variant\" must be the name of a variant as a non-empty string; leave it out for none";
                out.reason = runner::reason::kInvalidArgument;
                return serve;
            }
            if (variant_given)
            {
                serve.variant = std::move(variant);
            }
            for (const auto& [key, target] :
                 {std::pair{"disable", &serve.disable}, std::pair{"enable", &serve.enable},
                  std::pair{"manual", &serve.manual}})
            {
                const auto arr = tree.find_child(root, ryml::to_csubstr(key));
                if (arr == ryml::NONE)
                {
                    continue;
                }
                if (!tree.is_seq(arr))
                {
                    out.message = std::string("prepare: \"") + key + "\" must be a JSON array of non-empty participant names";
                    out.reason = runner::reason::kInvalidArgument;
                    return serve;
                }
                for (auto child = tree.first_child(arr); child != ryml::NONE; child = tree.next_sibling(child))
                {
                    if (!tree.has_val(child) || tree.is_container(child) || !tree.is_val_quoted(child) ||
                        tree.val(child).empty())
                    {
                        out.message =
                            std::string("prepare: \"") + key + "\" must be a JSON array of non-empty participant names";
                        out.reason = runner::reason::kInvalidArgument;
                        return serve;
                    }
                    target->push_back(config::detail::to_string(tree.val(child)));
                }
            }
        }
        else if (*out.name == "stop" && !single_run)
        {
            if (tree.find_child(root, ryml::csubstr("force", 5)) != ryml::NONE)
            {
                const auto force = scalar("force");
                if (!force || force->second || (force->first != "true" && force->first != "false"))
                {
                    out.message = "stop: \"force\" must be true or false; leave it out for false";
                    out.reason = runner::reason::kInvalidArgument;
                    return serve;
                }
                serve.force = (force->first == "true");
            }
        }
        else if (*out.name == "step" || *out.name == "run_until")
        {
            if (*out.name == "step")
            {
                const auto ms = scalar("ms");
                std::int64_t value = 0;
                if (!ms || ms->second || ms->first.empty() || !whole_number(ms->first, value) ||
                    value < 1 || value > config::kMaxMillis)
                {
                    out.message = "step needs \"ms\", a whole number of milliseconds of virtual time from 1 to " +
                                  std::to_string(config::kMaxMillis) + ", such as {\"command\":\"step\",\"ms\":100}";
                    out.reason = runner::reason::kInvalidArgument;
                    return serve;
                }
                out.ms = value;
            }
            else
            {
                const auto at = scalar("at_ms");
                std::int64_t value = 0;
                if (!at || at->second || at->first.empty() || !whole_number(at->first, value) ||
                    value < 0 || value > config::kMaxMillis)
                {
                    out.message = "run_until needs \"at_ms\", the virtual time to stand still at, a whole number of "
                                  "milliseconds from 0 to " +
                                  std::to_string(config::kMaxMillis) + ", such as {\"command\":\"run_until\",\"at_ms\":5000}";
                    out.reason = runner::reason::kInvalidArgument;
                    return serve;
                }
                out.at_ms = value;
            }
            if (tree.find_child(root, ryml::csubstr("if_time_epoch", 13)) != ryml::NONE)
            {
                const auto epoch = scalar("if_time_epoch");
                std::int64_t epoch_value = 0;
                if (!epoch || epoch->second || epoch->first.empty() || !whole_number(epoch->first, epoch_value) ||
                    epoch_value < 0)
                {
                    out.message = *out.name + ": \"if_time_epoch\" must be a non-negative whole number (from 0 to " +
                                  std::to_string(std::numeric_limits<std::int64_t>::max()) +
                                  "); leave it out to omit the epoch check";
                    out.reason = runner::reason::kInvalidArgument;
                    return serve;
                }
                out.if_time_epoch = static_cast<std::uint64_t>(epoch_value);
            }
        }
        else if (*out.name == "speed")
        {
            const auto value = scalar("value");
            if (!value || value->second != (value->first == "max") || !config::parse_speed(value->first, out.speed))
            {
                out.message = "speed needs \"value\", a number of simulation seconds per wall-clock second from 0.000001 "
                              "to 1000000 or \"max\", such as {\"command\":\"speed\",\"value\":1}";
                out.reason = runner::reason::kInvalidArgument;
                return serve;
            }
        }
        else if (*out.name == "run_scenario")
        {
            runner::DynamicScenarioRequest req;
            req.command_id = out.id;
            bool scenario_given = false;
            bool yaml_given = false;
            bool case_given = false;
            bool files_beside_given = false;
            if (!text("scenario", req.scenario, scenario_given))
            {
                out.message = "run_scenario: \"scenario\" must be a non-empty file path string";
                out.reason = runner::reason::kInvalidArgument;
                return serve;
            }
            if (!text("yaml", req.yaml, yaml_given))
            {
                out.message = "run_scenario: \"yaml\" must be a non-empty YAML string";
                out.reason = runner::reason::kInvalidArgument;
                return serve;
            }
            if (scenario_given && yaml_given)
            {
                out.message = "run_scenario: cannot give both \"scenario\" and \"yaml\"; choose one";
                out.reason = runner::reason::kInvalidArgument;
                return serve;
            }
            if (!scenario_given && !yaml_given)
            {
                out.message = "run_scenario: requires either \"scenario\" (file path) or \"yaml\" (inline YAML)";
                out.reason = runner::reason::kInvalidArgument;
                return serve;
            }
            if (!text("case", req.scenario_case, case_given))
            {
                out.message = "run_scenario: \"case\" must be a non-empty case name string; leave it out for none";
                out.reason = runner::reason::kInvalidArgument;
                return serve;
            }
            if (!text("files_beside", req.files_beside, files_beside_given))
            {
                out.message =
                    "run_scenario: \"files_beside\" must be a non-empty directory path string; leave it out for none";
                out.reason = runner::reason::kInvalidArgument;
                return serve;
            }
            std::vector<config::Finding> param_findings;
            CommandParamsReader reader(doc, param_findings);
            std::vector<config::ParamValue> typed_params;
            std::vector<config::ParamValue> cli_params;
            if (const auto p_node = tree.find_child(root, ryml::csubstr("params", 6)); p_node != ryml::NONE)
            {
                typed_params = reader.read_typed_params(p_node);
            }
            if (const auto cp_node = tree.find_child(root, ryml::csubstr("cli_params", 10)); cp_node != ryml::NONE)
            {
                cli_params = reader.read_cli_params(cp_node);
            }
            if (!param_findings.empty())
            {
                out.message = param_findings.front().message;
                out.reason = runner::reason::kInvalidArgument;
                return serve;
            }
            // cli_params win over params regardless of key order.
            req.params = std::move(cli_params);
            for (config::ParamValue& p : typed_params)
            {
                if (std::none_of(req.params.begin(), req.params.end(),
                                 [&](const config::ParamValue& existing) { return existing.name == p.name; }))
                {
                    req.params.push_back(std::move(p));
                }
            }
            serve.dynamic_scenario = std::move(req);
        }
    }
    catch (const config::detail::YamlSyntaxError&)
    {
        out.message = "the line is not valid JSON: " + kExpected;
        out.reason = runner::reason::kInvalidCommand;
        return serve;
    }
    runner::Command accepted = runner::Command::make(std::move(*out.name), out.id);
    accepted.ms = out.ms;
    accepted.speed = out.speed;
    accepted.at_ms = out.at_ms;
    accepted.if_time_epoch = out.if_time_epoch;
    serve.command = std::move(accepted);
    return serve;
}

} // namespace

std::optional<runner::Command> parse_command(std::string_view line)
{
    std::optional<ServeCommand> parsed = parse(line, true);
    return parsed ? std::optional<runner::Command>(std::move(parsed->command)) : std::nullopt;
}

std::optional<ServeCommand> parse_serve_command(std::string_view line) { return parse(line, false); }

void CommandInput::append(std::string_view bytes)
{
    while (!bytes.empty())
    {
        const auto end = bytes.find('\n');
        const std::string_view part = bytes.substr(0, end);
        if (!skipping_)
        {
            pending_.append(part);
            if (pending_.size() > kMaxCommandLine)
            {
                runner::Command tooLong;
                tooLong.message = "the line is longer than " + std::to_string(kMaxCommandLine) + " bytes";
                tooLong.reason = runner::reason::kInvalidCommand;
                too_long(tooLong);
                pending_.clear();
                skipping_ = true;
            }
        }
        if (end == std::string_view::npos)
        {
            return;
        }
        if (!skipping_)
        {
            line(pending_);
        }
        pending_.clear();
        skipping_ = false;
        bytes.remove_prefix(end + 1);
    }
}

void CommandInput::finish()
{
    if (!skipping_ && !pending_.empty())
    {
        line(pending_);
    }
    pending_.clear();
    skipping_ = false;
}

void CommandInput::too_long(const runner::Command& command)
{
    ServeCommand serve;
    serve.command = command;
    on_command_(serve);
}

void CommandInput::line(std::string_view text)
{
    if (auto command = parse(text, single_run_))
    {
        on_command_(*command);
    }
}

} // namespace vehicle_sil::launch
