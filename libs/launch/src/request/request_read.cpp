// SPDX-License-Identifier: MIT
//
// read_request_file(): the text of a request file (run --request, check --request) as a
// RequestFile. JSON, read by the reader that the configuration and the scenarios share, so that an
// unknown key and a key written twice are said in the same words. See request.hpp.
#include "vehicle_sil/launch/request.hpp"

#include "vehicle_sil/config/detail/yaml_reader.hpp"

#include <algorithm>
#include <cstdint>
#include <limits>
#include <map>
#include <set>
#include <string>
#include <utility>
#include <vector>

namespace vehicle_sil::launch {
namespace {

const std::vector<std::string> kKeys{"vehicle_sil_run_request", "variant",      "params",      "scenario",
                                     "case",                    "disable",      "enable",      "manual",
                                     "connect",                 "expect_xl",    "time_policy",  "speed", "start_paused",
                                     "strict",                  "stop_at_ms",   "late_tolerance_ms", "after_scenario",
                                     "record",                  "record_after_fail_ms", "record_events", "record_can",
                                     "can_max_bytes",           "allow_scenarios",      "samples",       "faults"};

class Reader : private config::detail::YamlReader
{
public:
    Reader(const config::detail::YamlDocument& doc, std::vector<config::Finding>& findings) : config::detail::YamlReader(doc, findings) {}

    RequestFile read(bool require_version = true)
    {
        RequestFile out;
        RunIntent& intent = out.intent;
        const ryml::id_type root = doc().root();
        bool version = false;
        ryml::id_type expectations = ryml::NONE;
        std::vector<config::ParamValue> file_params;
        std::vector<config::ParamValue> cli_params;
        std::map<std::string, std::size_t> seen;
        for (auto child = tree().first_child(root); child != ryml::NONE; child = tree().next_sibling(child))
        {
            const std::string key = config::detail::to_string(tree().key(child));
            if (!first_occurrence(seen, key, child))
            {
                continue;
            }
            if (key == "vehicle_sil_run_request")
            {
                version = true;
                std::int64_t value = 0;
                if (!plain_integer(child, value) || value != kRunRequestFormat)
                {
                    error("value", doc().line(child),
                          "vehicle_sil_run_request must be " + std::to_string(kRunRequestFormat) +
                              " (the version of the request file that this vehicle_sil_launch reads), not " +
                              shown_value(child));
                }
                continue;
            }
            if (key == "$schema")
            {
                continue; // an editor's: where the schema of this file is
            }
            const bool is_cli_params = !require_version && key == "cli_params";
            if (!is_cli_params && std::find(kKeys.begin(), kKeys.end(), key) == kKeys.end())
            {
                unknown_key(child, key, "", kKeys);
                continue;
            }
            const std::size_t before = findings_.size();
            if (key == "variant")
            {
                intent.variant = text(child, "variant", "the name of a variant of the configuration");
            }
            else if (key == "scenario")
            {
                intent.scenario = text(child, "scenario",
                                       "the path of a scenario file (from the directory of the configuration file)");
            }
            else if (key == "case")
            {
                intent.scenario_case = text(child, "case", "the name of a case of the scenario");
            }
            else if (key == "params")
            {
                file_params = read_params(child, "", config::ParamSource::RequestFile);
                for (config::ParamValue& param : file_params)
                {
                    param.line = 0; // a line of the configuration file, which this is not
                }
            }
            else if (is_cli_params)
            {
                cli_params = read_cli_params(child);
            }
            else if (key == "disable")
            {
                intent.disable = names(child, key);
            }
            else if (key == "enable")
            {
                intent.enable = names(child, key);
            }
            else if (key == "manual")
            {
                intent.manual = names(child, key);
            }
            else if (key == "connect")
            {
                connect(child, intent.connect);
            }
            else if (key == "expect_xl")
            {
                expectations = child; // bind by network after reading connect, in either key order
            }
            else if (key == "time_policy")
            {
                const std::optional<config::TimePolicy> policy =
                    quoted(child) ? config::time_policy_named(config::detail::to_string(tree().val(child))) : std::nullopt;
                if (policy)
                {
                    intent.time_policy = *policy;
                }
                else
                {
                    error("value", doc().line(child),
                          "time_policy must be \"realtime\" (a run that is connected outside the simulation goes at speed "
                          "1; the default) or \"free\" (its speed and time can be changed), not " +
                              shown_value(child));
                }
            }
            else if (key == "speed")
            {
                // A number, or the text "max".
                const std::string written = is_scalar(child) && !is_null(child) ? config::detail::to_string(tree().val(child)) : "";
                std::optional<double> speed;
                if (is_scalar(child) && !is_null(child) && config::parse_speed(written, speed) && quoted(child) == !speed)
                {
                    intent.speed.emplace(speed);
                }
                else
                {
                    error("value", doc().line(child),
                          "speed must be a number of simulation seconds per wall-clock second from 0.000001 to 1000000 (1: "
                          "real time, 2: twice as fast) or \"max\" (as fast as possible), not " +
                              shown_value(child));
                }
            }
            else if (key == "start_paused")
            {
                intent.start_paused = flag(child, key);
            }
            else if (key == "strict")
            {
                intent.strict = flag(child, key);
            }
            else if (key == "stop_at_ms" || key == "late_tolerance_ms")
            {
                const bool positive = key == "stop_at_ms";
                const std::int64_t min = positive ? 1 : 0;
                std::int64_t value = 0;
                const bool in_range =
                    plain_integer(child, value) &&
                    (positive ? config::valid_positive_millis(value) : config::valid_non_negative_millis(value));
                if (!in_range)
                {
                    error("value", doc().line(child), key + " must be an integer from " + std::to_string(min) +
                              " to " + std::to_string(config::kMaxMillis) + ", not " + shown_value(child));
                }
                else if (positive)
                {
                    intent.stop_at_ms = value;
                }
                else
                {
                    intent.late_tolerance_ms = value;
                }
            }
            else if (key == "after_scenario")
            {
                const std::optional<config::AfterScenario> after =
                    quoted(child) ? config::after_scenario_named(config::detail::to_string(tree().val(child))) : std::nullopt;
                if (after)
                {
                    intent.after_scenario = *after;
                }
                else
                {
                    error("value", doc().line(child),
                          "after_scenario must be \"stop\" (end the run when the scenario finishes; the default) or "
                          "\"pause\" (pause the run for manual control when the scenario passes), not " +
                              shown_value(child));
                }
            }
            else if (key == "record")
            {
                intent.record = record_variables(child);
            }
            else if (key == "record_after_fail_ms")
            {
                std::int64_t value = 0;
                if (!plain_integer(child, value) || value < 1 || value > kMaxRecordAfterFailMs)
                {
                    error("value", doc().line(child),
                          "record_after_fail_ms must be an integer from 1 to " +
                              std::to_string(kMaxRecordAfterFailMs) + ", not " + shown_value(child));
                }
                else
                {
                    intent.record_after_fail_ms = value;
                }
            }
            else if (key == "record_events")
            {
                intent.record_events = flag(child, key);
            }
            else if (key == "record_can")
            {
                intent.record_can = flag(child, key);
            }
            else if (key == "can_max_bytes")
            {
                std::int64_t value = 0;
                if (!plain_integer(child, value) || value < static_cast<std::int64_t>(kMinCanMaxBytes) ||
                    static_cast<std::uint64_t>(value) > kMaxCanMaxBytes)
                {
                    error("value", doc().line(child),
                          "can_max_bytes must be an integer from " + std::to_string(kMinCanMaxBytes) +
                              " to " + std::to_string(kMaxCanMaxBytes) + ", not " + shown_value(child));
                }
                else
                {
                    intent.can_max_bytes = static_cast<std::uint64_t>(value);
                }
            }
            else if (key == "allow_scenarios")
            {
                intent.allow_scenarios = flag(child, key);
            }
            else if (key == "samples")
            {
                intent.samples = read_samples(child);
            }
            else if (key == "faults")
            {
                intent.faults = read_faults(child, "", /*require_quoted_strings=*/true);
            }
            if (findings_.size() == before)
            {
                out.fields.push_back(key);
            }
        }
        if (expectations != ryml::NONE)
        {
            expect_xl(expectations, intent.connect);
        }
        if (!version && require_version)
        {
            error("value", root == ryml::NONE ? 0 : doc().line(root),
                  "vehicle_sil_run_request is missing: write \"vehicle_sil_run_request\": " +
                      std::to_string(kRunRequestFormat) + " (it says that this is a request file, and of which version)");
        }
        // Merge params and cli_params (CommandLine wins over RequestFile regardless of key order).
        intent.params = std::move(cli_params);
        for (config::ParamValue& param : file_params)
        {
            if (std::none_of(intent.params.begin(), intent.params.end(),
                             [&](const config::ParamValue& p) { return p.name == param.name; }))
            {
                intent.params.push_back(std::move(param));
            }
        }
        both(intent.disable, intent.enable, "enable", "");
        both(intent.disable, intent.manual, "manual", " (disable leaves it out, manual has you start it)");
        return out;
    }

private:
    bool quoted(ryml::id_type node) const { return is_scalar(node) && !is_null(node) && tree().is_val_quoted(node); }

    /// "cli_params": { "<name>": "<value>" } (serve stdin intent only; read as CLI --param).
    std::vector<config::ParamValue> read_cli_params(ryml::id_type node)
    {
        std::vector<config::ParamValue> out;
        if (!tree().is_map(node))
        {
            error("value", doc().line(node),
                  "cli_params must be a mapping of parameter names to string values (cli_params: { \"idle_rpm\": \"800\" }), not " +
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
            if (!first_occurrence(seen, param.name, child, "cli_params: "))
            {
                continue;
            }
            if (!config::is_param_name(param.name))
            {
                error("value", doc().line(child),
                      "cli_params: '" + param.name +
                          "' cannot be a parameter's name: use letters, digits and _ (not a digit first), as a scenario "
                          "writes it in ${...}");
                continue;
            }
            if (!quoted(child))
            {
                error("value", doc().line(child),
                      "cli_params: " + param.name + " must be a string value (as passed to --param), not " + shown_value(child));
                continue;
            }
            param.text = config::detail::to_string(tree().val(child));
            param.quoted = false;
            out.push_back(std::move(param));
        }
        return out;
    }

    /// A text that is not empty; "" with an error.
    std::string text(ryml::id_type node, const std::string& key, const std::string& meaning)
    {
        std::string out = quoted(node) ? config::detail::to_string(tree().val(node)) : std::string{};
        if (out.empty())
        {
            error("value", doc().line(node), key + " must be " + meaning + " as a text, not " + shown_value(node));
        }
        return out;
    }

    bool flag(ryml::id_type node, const std::string& key)
    {
        const std::string written = is_scalar(node) && !quoted(node) && !is_null(node) ? config::detail::to_string(tree().val(node)) : "";
        if (written != "true" && written != "false")
        {
            error("value", doc().line(node), key + " must be true or false, not " + shown_value(node));
        }
        return written == "true";
    }

    /// A list of participant names.
    std::vector<std::string> names(ryml::id_type node, const std::string& key)
    {
        std::vector<std::string> out;
        if (!tree().is_seq(node))
        {
            error("value", doc().line(node),
                  key + " must be a list of participant names (" + key + ": [\"Engine\"]), not " + shown_value(node));
            return out;
        }
        for (auto child = tree().first_child(node); child != ryml::NONE; child = tree().next_sibling(child))
        {
            if (!quoted(child) || tree().val(child).empty())
            {
                error("value", doc().line(child),
                      key + " must be a list of participant names, each a text; one of them is " + shown_value(child));
                continue;
            }
            out.push_back(config::detail::to_string(tree().val(child)));
        }
        return out;
    }

    /// "samples": "every_step" or a non-empty list of non-empty participant names.
    SamplesSelection read_samples(ryml::id_type node)
    {
        SamplesSelection out;
        if (quoted(node))
        {
            if (config::detail::to_string(tree().val(node)) == "every_step")
            {
                out.mode = SamplesSelection::Mode::EveryStep;
                return out;
            }
            error("value", doc().line(node),
                  "samples must be \"every_step\" or a non-empty list of participant names (samples: [\"Engine\"]), not " +
                      shown_value(node));
            return out;
        }
        if (!tree().is_seq(node))
        {
            error("value", doc().line(node),
                  "samples must be \"every_step\" or a non-empty list of participant names (samples: [\"Engine\"]), not " +
                      shown_value(node));
            return out;
        }
        if (!tree().has_children(node))
        {
            error("value", doc().line(node),
                  "samples must be \"every_step\" or a non-empty list of participant names (samples: [\"Engine\"]), not "
                  "an empty list");
            return out;
        }
        const std::size_t before = findings_.size();
        for (auto child = tree().first_child(node); child != ryml::NONE; child = tree().next_sibling(child))
        {
            if (!quoted(child) || tree().val(child).empty())
            {
                error("value", doc().line(child),
                      "samples must be \"every_step\" or a non-empty list of participant names, each a non-empty text; "
                      "one of them is " +
                          shown_value(child));
                continue;
            }
            std::string name = config::detail::to_string(tree().val(child));
            if (std::find(out.participants.begin(), out.participants.end(), name) == out.participants.end())
            {
                out.participants.push_back(std::move(name));
            }
        }
        if (findings_.size() == before)
        {
            out.mode = SamplesSelection::Mode::Participants;
        }
        return out;
    }

    /// A list of "<participant>.<variable>" names to record.
    std::vector<std::string> record_variables(ryml::id_type node)
    {
        std::vector<std::string> out;
        if (!tree().is_seq(node))
        {
            error("value", doc().line(node),
                  "record must be a list of variables (record: [\"Engine.engine.speed\"]), not " + shown_value(node));
            return out;
        }
        for (auto child = tree().first_child(node); child != ryml::NONE; child = tree().next_sibling(child))
        {
            if (!quoted(child) || tree().val(child).empty())
            {
                error("value", doc().line(child),
                      "record must be a list of variables, each a non-empty text; one of them is " + shown_value(child));
                continue;
            }
            out.push_back(config::detail::to_string(tree().val(child)));
        }
        return out;
    }

    void ethernet_connect(ryml::id_type node, config::ConnectRequest& request)
    {
        request.ethernet_fields = true;
        request.target = config::kNoTarget;
        std::map<std::string, std::size_t> seen;
        for (auto child = tree().first_child(node); child != ryml::NONE; child = tree().next_sibling(child))
        {
            const std::string key = config::detail::to_string(tree().key(child));
            const std::string at = "connect." + request.network + ".";
            if (!first_occurrence(seen, key, child, at))
            {
                continue;
            }
            if (key != "physical" && key != "virtual")
            {
                error("unknown-key", doc().line(child), at + key + ": expected physical or virtual");
            }
            else if (!quoted(child))
            {
                error("value", doc().line(child), at + key + " must be a target as text, not " + shown_value(child));
            }
            else
            {
                std::string target = config::detail::to_string(tree().val(child));
                if (target.empty() || target == config::kNoTarget)
                {
                    error("value", doc().line(child), at + key + ": omit the field for an unconnected NIC");
                }
                else if (key == "physical")
                {
                    request.target = std::move(target);
                }
                else
                {
                    request.virtual_target = std::move(target);
                }
            }
        }
    }

    /// "connect": { "<network>": "<target>" or { "physical": "<target>", "virtual": "<target>" } }.
    void connect(ryml::id_type node, std::vector<config::ConnectRequest>& out)
    {
        if (!tree().is_map(node))
        {
            error("value", doc().line(node),
                  "connect must be a mapping of network names to targets (connect: { \"CAN1\": \"physical:1\" }; "
                  "the target as --connect takes it, \"none\": SIL Kit only), not " +
                      shown_value(node));
            return;
        }
        std::map<std::string, std::size_t> seen;
        for (auto child = tree().first_child(node); child != ryml::NONE; child = tree().next_sibling(child))
        {
            const std::string network = config::detail::to_string(tree().key(child));
            if (!first_occurrence(seen, network, child, "connect: "))
            {
                continue;
            }
            if (network.empty() || (!tree().is_map(child) && !quoted(child)))
            {
                error("value", doc().line(child),
                      "connect: " + (network.empty() ? std::string("a network needs its name") : network + " must be a target") +
                          " as a text (\"CAN1\": \"physical:1\"; \"none\": SIL Kit only), not " + shown_value(child));
                continue;
            }
            config::ConnectRequest& request = out.emplace_back();
            request.network = network;
            if (tree().is_map(child))
            {
                ethernet_connect(child, request);
            }
            else
            {
                request.target = config::detail::to_string(tree().val(child));
            }
        }
    }

    void expect_xl(ryml::id_type node, std::vector<config::ConnectRequest>& requests)
    {
        if (!tree().is_map(node) || tree().first_child(node) == ryml::NONE)
        {
            error("value", doc().line(node), "expect_xl must map each Vector XL network to four integers");
            return;
        }
        std::map<std::string, std::size_t> seen;
        for (auto child = tree().first_child(node); child != ryml::NONE; child = tree().next_sibling(child))
        {
            const std::string network = config::detail::to_string(tree().key(child));
            if (!first_occurrence(seen, network, child, "expect_xl: "))
            {
                continue;
            }
            auto request = std::find_if(requests.begin(), requests.end(),
                                        [&](const auto& r) { return r.network == network; });
            if (request == requests.end())
            {
                error("value", doc().line(child), "expect_xl: no connect target for " + network);
                continue;
            }
            config::XlExpectation values{};
            std::size_t count = 0;
            if (tree().is_seq(child))
            {
                for (auto item = tree().first_child(child); item != ryml::NONE; item = tree().next_sibling(item))
                {
                    std::int64_t value = 0;
                    if (count == values.size() || !plain_integer(item, value) || value < 0 ||
                        value > std::numeric_limits<std::uint32_t>::max())
                    {
                        error("value", doc().line(item), "expect_xl: expected four unsigned 32-bit integers for " + network);
                        return;
                    }
                    values[count++] = static_cast<std::uint32_t>(value);
                }
            }
            if (count != values.size())
            {
                error("value", doc().line(child), "expect_xl: expected [hw_type, hw_index, serial, hw_channel] for " + network);
                return;
            }
            request->expect_xl = values;
        }
        std::set<std::string> selectors;
        std::set<std::pair<bool, config::XlExpectation>> channels;
        for (const auto& request : requests)
        {
            // An unpinned target such as virtual:1 may name an Ethernet interface.
            // Only the simulation configuration can tell us whether it needs a pin.
            if (!request.expect_xl)
            {
                continue;
            }
            const auto key = config::connect_device_key(NetworkKind::Can, request.target);
            if (!key.starts_with("xl:"))
            {
                error("value", doc().line(node), "expect_xl must cover exactly the XL connections: check " + request.network);
            }
            else if (!selectors.insert(key).second ||
                     !channels.emplace(key.starts_with("xl:virtual:"), *request.expect_xl).second)
            {
                error("value", doc().line(node), "expect_xl: duplicate XL channel for " + request.network);
            }
        }
    }

    /// The names that are in both lists of the file: it cannot mean both.
    void both(const std::vector<std::string>& disable, const std::vector<std::string>& other, const std::string& key,
              const std::string& meaning)
    {
        std::vector<std::string> said;
        for (const std::string& name : other)
        {
            if (std::find(disable.begin(), disable.end(), name) != disable.end() &&
                std::find(said.begin(), said.end(), name) == said.end())
            {
                said.push_back(name);
                error("value", 0, "disable and " + key + " both name " + name + ": keep one of them" + meaning);
            }
        }
    }
};

RequestFileRead read_request_impl(std::string_view text, std::string_view shown, bool require_version)
{
    RequestFileRead out;
    std::vector<config::Finding> found;
    std::string_view content = text;
    if (content.substr(0, 3) == "\xEF\xBB\xBF")
    {
        content.remove_prefix(3);
    }
    const auto first = content.find_first_not_of(" \t\r\n");
    if (first == std::string_view::npos || content[first] != '{')
    {
        found.push_back(config::Finding{config::Severity::Error, "value",
                                std::string(first == std::string_view::npos ? "the file is empty" : "this is not a JSON object") +
                                    ": a request file is { \"vehicle_sil_run_request\": " + std::to_string(kRunRequestFormat) +
                                    ", ... } with what to run (docs/simulation-run.md; schema/run-request.schema.json)",
                                0, "", ""});
    }
    else
    {
        try
        {
            const config::detail::YamlDocument doc(text);
            RequestFile file = Reader(doc, found).read(require_version);
            if (found.empty())
            {
                file.shown = std::string(shown);
                out.file = std::move(file);
            }
        }
        catch (const config::detail::YamlSyntaxError& e)
        {
            found.push_back(config::Finding{config::Severity::Error, "syntax", "syntax error: " + e.message(), e.line(), "", "", e.context()});
        }
    }
    // A usage error of the command: it is said before any file of the simulation is read.
    for (config::Finding& finding : found)
    {
        finding.code = "usage";
        finding.file = std::string(shown);
        finding.message = std::string(shown) + (finding.line > 0 ? ", line " + std::to_string(finding.line) : "") + ": " +
                          finding.message;
        out.findings.push_back(std::move(finding));
    }
    return out;
}

} // namespace

RequestFileRead read_request_file(std::string_view text, std::string_view shown)
{
    return read_request_impl(text, shown, true);
}

RequestFileRead read_request_intent(std::string_view text, std::string_view shown)
{
    return read_request_impl(text, shown, false);
}

} // namespace vehicle_sil::launch
