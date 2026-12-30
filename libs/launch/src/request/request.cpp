// SPDX-License-Identifier: MIT
#include "vehicle_sil/launch/request.hpp"

#include "vehicle_sil/core/registry_uri.hpp"

#include <algorithm>
#include <cmath>

namespace vehicle_sil::launch {
namespace {

config::Finding usage(std::string message)
{
    config::Finding f;
    f.code = "usage";
    f.message = std::move(message);
    return f;
}

bool has(const std::vector<std::string>& names, const std::string& name)
{
    return std::find(names.begin(), names.end(), name) != names.end();
}

bool valid_derived_plugin_name(std::string_view name) noexcept
{
    if (name.empty() || name.size() > 128 || name == "." || name == "..")
    {
        return false;
    }
    for (const unsigned char c : name)
    {
        const bool ok = (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '_' ||
                        c == '-' || c == '.';
        if (!ok)
        {
            return false;
        }
    }
    return true;
}

bool is_absolute_utf8_path(std::string_view utf8)
{
    if (utf8.empty())
    {
        return false;
    }
    const std::u8string_view u8(reinterpret_cast<const char8_t*>(utf8.data()), utf8.size());
    return std::filesystem::path(u8).is_absolute();
}

/// Adds the names of `more` (the file's list `key`) that are not in `names` yet and not in
/// `against` or `against2`, and notes each in `from_file` as "<key> <name>".
bool add_names(std::vector<std::string>& names, const std::vector<std::string>& more, const std::vector<std::string>& against,
               const std::vector<std::string>& against2, const std::string& key, std::vector<std::string>& from_file)
{
    bool added = false;
    for (const std::string& name : more)
    {
        if (!has(names, name) && !has(against, name) && !has(against2, name))
        {
            names.push_back(name);
            from_file.push_back(key + " " + name);
            added = true;
        }
    }
    return added;
}

} // namespace

std::vector<config::Finding> validate_timing(const RunRequest& request)
{
    const RunIntent& intent = request.intent;
    const RunHost& host = request.host;
    config::TimingValues values;
    values.stop_at_ms = intent.stop_at_ms;
    values.late_tolerance_ms = intent.late_tolerance_ms;
    values.speed = intent.speed;
    values.start_timeout_ms = host.start_timeout_ms;
    values.stop_timeout_ms = host.stop_timeout_ms;
    if (host.timeout)
    {
        values.timeout_ms = host.timeout->count();
    }
    values.describe_timeout_ms = host.describe_timeout.count();
    std::vector<config::Finding> out = config::validate_timing_values(values);
    if (intent.record_after_fail_ms &&
        (*intent.record_after_fail_ms < 1 || *intent.record_after_fail_ms > kMaxRecordAfterFailMs))
    {
        const std::string tail =
            request.origin.named("record_after_fail_ms", "--record-after-fail-ms", "record_after_fail_ms");
        out.push_back(usage(tail + " must be between 1 and " + std::to_string(kMaxRecordAfterFailMs)));
    }
    return out;
}

std::vector<config::Finding> validate_request(const RunRequest& request, RequestCommand command)
{
    const RunIntent& intent = request.intent;
    const RunHost& host = request.host;
    const config::RequestOrigin& origin = request.origin;
    const std::string scenario = origin.named("scenario", "--scenario", "scenario");
    const std::string paused = origin.named("start_paused", "--start-paused", "start_paused");
    std::vector<config::Finding> out = validate_timing(request);
    for (const auto& r : intent.connect)
    {
        if (r.expect_xl && std::count_if(intent.connect.begin(), intent.connect.end(),
                                         [&](const auto& other) { return other.network == r.network; }) > 1)
        {
            out.push_back(usage("--connect cannot override the expect_xl selection for " + r.network));
        }
    }
    // A test takes the scenarios of its own list: a parameter is for each of them.
    // The params of a request file wait for a run with a scenario: one file serves runs with and without.
    const bool typed = std::any_of(intent.params.begin(), intent.params.end(),
                                   [](const config::ParamValue& p) { return p.source != config::ParamSource::RequestFile; });
    if (command != RequestCommand::Test && typed && !intent.scenario && !intent.allow_scenarios)
    {
        out.push_back(usage("--param sets a parameter of a scenario: give --scenario <file> too, or leave --param out"));
    }
    if (command != RequestCommand::Test && intent.scenario_case && !intent.scenario)
    {
        const std::string case_ref = origin.named("case", "--case", "case");
        out.push_back(usage(case_ref + " chooses a case of a scenario: " +
                            (origin.has("case")
                                 ? "give --scenario <file> or \"scenario\" in " + origin.file + ", or leave " + case_ref + " out"
                                 : "give --scenario <file> too, or leave --case out")));
    }
    if (!host.timeline.empty() && !intent.scenario && intent.record.empty() && !intent.record_events && !intent.record_can)
    {
        out.push_back(usage("--timeline needs --scenario, --record, --record-events or --record-can: give --scenario "
                            "<file>, at least one --record <participant>.<variable>, --record-events or --record-can, "
                            "or leave --timeline out"));
    }
    if (command == RequestCommand::Test)
    {
        if (intent.scenario)
        {
            out.push_back(usage("test does not accept " + scenario +
                                ": test selects scenarios from positional arguments (or <config_dir>/scenarios); "
                                "run one scenario with vehicle_sil_launch run --scenario <file>"));
        }
        if (intent.scenario_case)
        {
            const std::string case_ref = origin.named("case", "--case", "case");
            out.push_back(usage("test does not accept " + case_ref +
                                ": test selects cases across scenarios with --case; "
                                "run one case with vehicle_sil_launch run --scenario <file> --case <name>"));
        }
        if (!intent.manual.empty())
        {
            const std::string manual_ref = origin.named("manual", "--manual", "manual");
            out.push_back(usage("test does not accept " + manual_ref +
                                ": test runs scenarios non-interactively and cannot wait for manual participants; "
                                "run one scenario with vehicle_sil_launch run --scenario <file>"));
        }
        if (!intent.record.empty())
        {
            const std::string rec_opt = origin.named("record", "--record", "record");
            out.push_back(usage("test does not accept " + rec_opt +
                                ": test does not write --timeline files; "
                                "run one simulation with vehicle_sil_launch run --timeline <file>"));
        }
    }
    if (intent.record_events && command == RequestCommand::Test)
    {
        const std::string events_opt = origin.named("record_events", "--record-events", "record_events");
        out.push_back(usage("test does not accept " + events_opt +
                            ": run one simulation with vehicle_sil_launch run --record-events"));
    }
    if (intent.record_can && command == RequestCommand::Test)
    {
        const std::string can_opt = origin.named("record_can", "--record-can", "record_can");
        out.push_back(usage("test does not accept " + can_opt +
                            ": run one simulation with vehicle_sil_launch run --record-can"));
    }
    if (intent.can_max_bytes)
    {
        const std::string max_opt = origin.named("can_max_bytes", "--can-max-bytes", "can_max_bytes");
        if (command == RequestCommand::Test)
        {
            out.push_back(usage("test does not accept " + max_opt +
                                ": run one simulation with vehicle_sil_launch run --record-can --can-max-bytes <bytes>"));
        }
        else
        {
            if (*intent.can_max_bytes < kMinCanMaxBytes || *intent.can_max_bytes > kMaxCanMaxBytes)
            {
                out.push_back(usage(max_opt + " must be between " + std::to_string(kMinCanMaxBytes) + " and " +
                                    std::to_string(kMaxCanMaxBytes) + " bytes"));
            }
            if (!intent.record_can)
            {
                out.push_back(usage(max_opt + " requires --record-can (or \"record_can\": true): enable CAN recording or leave " +
                                    max_opt + " out"));
            }
        }
    }
    if (intent.allow_scenarios)
    {
        const std::string allow_opt = origin.named("allow_scenarios", "--allow-scenarios", "allow_scenarios");
        if (command == RequestCommand::Test)
        {
            out.push_back(usage("test does not accept " + allow_opt +
                                ": test runs static scenarios non-interactively; run one simulation with "
                                "vehicle_sil_launch run --stdin-commands --allow-scenarios or serve"));
        }
        else
        {
            if (intent.scenario)
            {
                out.push_back(usage(allow_opt + " cannot be used with " + scenario +
                                    ": use either a static scenario or dynamic scenarios submitted during a free-run"));
            }
            if (command == RequestCommand::Run && !host.stdin_commands)
            {
                out.push_back(usage(allow_opt +
                                    " requires --stdin-commands (or vehicle_sil_launch serve): dynamic scenarios are "
                                    "submitted via run_scenario commands on standard input"));
            }
        }
    }
    if (intent.samples.is_explicit())
    {
        const std::string samples_opt = origin.named("samples", "samples", "samples");
        if (intent.samples.mode == SamplesSelection::Mode::Participants &&
            (intent.samples.participants.empty() ||
             std::any_of(intent.samples.participants.begin(), intent.samples.participants.end(),
                         [](const std::string& name) { return name.empty(); })))
        {
            out.push_back(usage(samples_opt +
                                " must be \"every_step\" or a non-empty list of non-empty participant names"));
        }
        if (command == RequestCommand::Test)
        {
            out.push_back(usage("test does not accept " + samples_opt +
                                ": test runs static scenarios where each scenario controls its own samples; "
                                "use samples in a free-run with vehicle_sil_launch run --request <file> or serve"));
        }
        else if (intent.scenario)
        {
            out.push_back(usage(samples_opt + " cannot be used with " + scenario +
                                ": explicit samples selection is for free-runs only; in a static scenario, set "
                                "samples inside the scenario file"));
        }
    }
    if (intent.record_after_fail_ms)
    {
        const std::string tail = origin.named("record_after_fail_ms", "--record-after-fail-ms", "record_after_fail_ms");
        if (command == RequestCommand::Test)
        {
            out.push_back(usage("test does not accept " + tail +
                                ": run one scenario with vehicle_sil_launch run --scenario <file>"));
        }
        else if (!intent.scenario)
        {
            out.push_back(usage(tail + " needs a scenario: " +
                                (origin.has("record_after_fail_ms")
                                     ? "give --scenario <file> or \"scenario\" in " + origin.file + ", or leave " + tail + " out"
                                     : "give --scenario <file> too, or leave --record-after-fail-ms out")));
        }
    }
    if (!host.control_metrics.empty() && command != RequestCommand::Run)
    {
        out.push_back(usage(command == RequestCommand::Check
                                ? "--control-metrics is for run: check starts no participant"
                                : "--control-metrics is for run, not for test (which runs multiple simulations into one "
                                  "summary): run one simulation with vehicle_sil_launch run --control-metrics <file>"));
    }
    if (!host.external_registry_uri.empty())
    {
        if (command == RequestCommand::Check)
        {
            out.push_back(usage("--external-registry is for run, serve and test: check starts no participant"));
        }
        else if (const std::string err = external_registry_uri_error(host.external_registry_uri); !err.empty())
        {
            out.push_back(usage(err));
        }
    }
    if (command != RequestCommand::Test && intent.scenario && intent.start_paused)
    {
        // A pause that comes before the simulation runs makes a scenario's run stand still at 0 too
        // (the gate's pause, after the start window). What is refused here is the hold before the
        // start (hold_before_start(), which --start-paused with a control server is): where it
        // comes among the scenario's writes for 0 in the start window is not settled.
        out.push_back(usage(scenario + " cannot be used with " + paused +
                            ": the scenario writes its values for 0 before the first step and runs by itself; pause "
                            "and step it with --stdin-commands or from a Control Server client (--control) if needed"));
    }
    // What a check reads instead of the file and of the executables (a run and a test read both
    // themselves, as they start them), and the file it compares the commands with.
    if (command != RequestCommand::Check)
    {
        if (host.config_from_stdin)
        {
            out.push_back(usage("--text-from-stdin is for check: run and test read the configuration file itself, so "
                                "leave it out"));
        }
        if (!host.descriptions.empty())
        {
            out.push_back(usage("--descriptions is for check: run and test run --describe of each participant again "
                                "before they start it, so leave it out"));
        }
        if (!host.write_descriptions.empty())
        {
            out.push_back(usage("--write-descriptions is for check: leave it out, and write the descriptions with "
                                "vehicle_sil_launch check --write-descriptions <file>"));
        }
        if (!host.compare_commands.empty())
        {
            out.push_back(usage("--compare-commands is for check: leave it out, and compare the commands with "
                                "vehicle_sil_launch check --compare-commands <file>"));
        }
    }
    // A check starts nothing: it has neither of the two options, and nothing waits.
    if (command == RequestCommand::Test && intent.start_paused)
    {
        out.push_back(usage("test does not accept " + paused +
                            ": test runs scenarios non-interactively without pausing before virtual time 0"));
    }
    else if (command == RequestCommand::Run && intent.start_paused && !host.stdin_commands && !host.control)
    {
        out.push_back(usage(paused + " needs --stdin-commands or --control: without commands nothing could make the "
                                     "simulation go on (resume, step)"));
    }
    if (intent.after_scenario == config::AfterScenario::Pause)
    {
        const std::string after = origin.named("after_scenario", "--after-scenario", "after_scenario");
        if (command == RequestCommand::Test)
        {
            out.push_back(usage("test does not accept " + after + " \"pause\": test runs scenarios to completion"));
        }
        else
        {
            if (!intent.scenario)
            {
                out.push_back(usage(after + " \"pause\" requires a scenario: give --scenario <file> or \"scenario\" in the "
                                            "request, or use \"stop\""));
            }
            if (intent.stop_at_ms)
            {
                const std::string stopAt = origin.named("stop_at_ms", "--stop-at-ms", "stop_at_ms");
                out.push_back(usage(after + " \"pause\" cannot be used with " + stopAt +
                                    ": a paused handover keeps the run open instead of stopping at a stop time"));
            }
            if (command == RequestCommand::Run && !host.stdin_commands && !host.control)
            {
                out.push_back(usage(after + " \"pause\" needs --stdin-commands or --control: without commands nothing "
                                            "could resume or step the paused simulation"));
            }
        }
    }
    if (!host.derived_manifest.empty())
    {
        if (command == RequestCommand::Test)
        {
            out.push_back(usage("test does not accept --derived: run one static scenario with "
                                "vehicle_sil_launch run --scenario <file> --derived <manifest.json>"));
        }
        else if (!intent.scenario)
        {
            out.push_back(usage("--derived requires --scenario <file>: derived variable plugins are evaluated with "
                                "a static scenario"));
        }
        else if (intent.allow_scenarios)
        {
            out.push_back(usage("--derived cannot be used with --allow-scenarios: derived variable plugins are "
                                "supported with static scenarios only"));
        }
    }
    if (!host.allowed_derived_plugins.empty())
    {
        if (command != RequestCommand::Run)
        {
            out.push_back(usage("--allow-derived-plugin is for run only: check validates the declarative manifest "
                                "without loading any shared library"));
        }
        else if (host.derived_manifest.empty())
        {
            out.push_back(usage("--allow-derived-plugin requires --derived <manifest.json>"));
        }
        else
        {
            std::vector<std::string> seen;
            for (const AllowedDerivedPlugin& entry : host.allowed_derived_plugins)
            {
                if (!valid_derived_plugin_name(entry.name))
                {
                    out.push_back(usage("--allow-derived-plugin has invalid plugin name '" + entry.name +
                                        "': write --allow-derived-plugin <name>=<abs-path>"));
                    break;
                }
                if (!is_absolute_utf8_path(entry.path))
                {
                    out.push_back(usage("--allow-derived-plugin " + entry.name +
                                        ": library path must be absolute, not '" + entry.path + "'"));
                    break;
                }
                if (has(seen, entry.name))
                {
                    out.push_back(usage("--allow-derived-plugin " + entry.name +
                                        " is given twice: authorize each plugin name once"));
                    break;
                }
                seen.push_back(entry.name);
            }
        }
    }
    return out;
}

std::vector<config::Finding> validate_test_request_file(const RequestFile& file)
{
    return validate_request(with_request_file(RunRequest{}, file), RequestCommand::Test);
}

std::vector<config::ConnectRequest> merge_connect(std::span<const config::ConnectRequest> arguments, std::span<const config::ConnectRequest> file,
                                          std::vector<std::string>* from_file)
{
    std::vector<config::ConnectRequest> out(arguments.begin(), arguments.end());
    for (const config::ConnectRequest& written : file)
    {
        const bool given = std::any_of(arguments.begin(), arguments.end(),
                                       [&](const config::ConnectRequest& a) { return a.network == written.network; });
        if (given || written.target == config::kNoTarget)
        {
            continue;
        }
        out.push_back(written);
        if (from_file != nullptr)
        {
            from_file->push_back(written.network);
        }
    }
    return out;
}

RunRequest with_request_file(const RunRequest& arguments, const RequestFile& file, const RequestOverrides& overrides)
{
    RunRequest out = arguments;
    RunIntent& intent = out.intent;
    const RunIntent& given = arguments.intent;
    const RunIntent& written = file.intent;
    config::RequestOrigin& origin = out.origin;
    origin = {};
    origin.file = file.shown;
    const auto wrote = [&](const char* key) { return std::find(file.fields.begin(), file.fields.end(), key) != file.fields.end(); };
    if (!given.variant && written.variant)
    {
        intent.variant = written.variant;
        origin.fields.emplace_back("variant");
    }
    if (!given.scenario && written.scenario)
    {
        intent.scenario = written.scenario;
        origin.fields.emplace_back("scenario");
    }
    if (!given.scenario_case && written.scenario_case)
    {
        intent.scenario_case = written.scenario_case;
        origin.fields.emplace_back("case");
    }
    if (!given.speed && written.speed)
    {
        intent.speed = written.speed;
        origin.fields.emplace_back("speed");
    }
    if (!overrides.time_policy && wrote("time_policy"))
    {
        intent.time_policy = written.time_policy;
        origin.fields.emplace_back("time_policy");
    }
    if (!overrides.start_paused && !given.start_paused && written.start_paused)
    {
        intent.start_paused = true;
        origin.fields.emplace_back("start_paused");
    }
    if (!overrides.strict && !given.strict && written.strict)
    {
        intent.strict = true;
        origin.fields.emplace_back("strict");
    }
    if (!given.stop_at_ms && written.stop_at_ms)
    {
        intent.stop_at_ms = written.stop_at_ms;
        origin.fields.emplace_back("stop_at_ms");
    }
    if (!given.late_tolerance_ms && written.late_tolerance_ms)
    {
        intent.late_tolerance_ms = written.late_tolerance_ms;
        origin.fields.emplace_back("late_tolerance_ms");
    }
    if (!overrides.after_scenario && given.after_scenario == config::AfterScenario::Stop && wrote("after_scenario") &&
        written.after_scenario != config::AfterScenario::Stop)
    {
        intent.after_scenario = written.after_scenario;
        origin.fields.emplace_back("after_scenario");
    }
    if (!given.record_after_fail_ms && written.record_after_fail_ms)
    {
        intent.record_after_fail_ms = written.record_after_fail_ms;
        origin.fields.emplace_back("record_after_fail_ms");
    }
    if (!overrides.record_events && !given.record_events && written.record_events)
    {
        intent.record_events = true;
        origin.fields.emplace_back("record_events");
    }
    if (!overrides.record_can && !given.record_can && written.record_can)
    {
        intent.record_can = true;
        origin.fields.emplace_back("record_can");
    }
    if (!given.can_max_bytes && written.can_max_bytes)
    {
        intent.can_max_bytes = written.can_max_bytes;
        origin.fields.emplace_back("can_max_bytes");
    }
    if (!overrides.allow_scenarios && !given.allow_scenarios && written.allow_scenarios)
    {
        intent.allow_scenarios = true;
        origin.fields.emplace_back("allow_scenarios");
    }
    if (!given.samples.is_explicit() && written.samples.is_explicit())
    {
        intent.samples = written.samples;
        origin.fields.emplace_back("samples");
    }
    bool params = false;
    for (const config::ParamValue& param : written.params)
    {
        if (std::none_of(given.params.begin(), given.params.end(), [&](const config::ParamValue& p) { return p.name == param.name; }))
        {
            if (param.source == config::ParamSource::RequestFile)
            {
                params = true;
            }
            intent.params.push_back(param);
        }
    }
    if (params)
    {
        origin.fields.emplace_back("params");
    }
    intent.connect = merge_connect(given.connect, written.connect, &origin.connected);
    // A run or check must reject an override that would drop a pinned channel. Preserve
    // both sides for validate_request without changing the effective targets of connections.
    for (const auto& link : written.connect)
    {
        if (link.expect_xl && !has(origin.connected, link.network))
        {
            intent.connect.push_back(link);
        }
    }
    if (!origin.connected.empty())
    {
        origin.fields.emplace_back("connect");
    }
    if (add_names(intent.disable, written.disable, given.enable, given.manual, "disable", origin.participants))
    {
        origin.fields.emplace_back("disable");
    }
    if (add_names(intent.enable, written.enable, given.disable, {}, "enable", origin.participants))
    {
        origin.fields.emplace_back("enable");
    }
    if (add_names(intent.manual, written.manual, given.disable, {}, "manual", origin.participants))
    {
        origin.fields.emplace_back("manual");
    }
    std::vector<std::string> merged_record;
    bool record_from_file = false;
    for (const std::string& entry : written.record)
    {
        if (!has(merged_record, entry))
        {
            merged_record.push_back(entry);
            if (!has(given.record, entry))
            {
                record_from_file = true;
            }
        }
    }
    for (const std::string& entry : given.record)
    {
        if (!has(merged_record, entry))
        {
            merged_record.push_back(entry);
        }
    }
    intent.record = std::move(merged_record);
    if (record_from_file)
    {
        origin.fields.emplace_back("record");
    }
    std::vector<config::CanFaultConfig> merged_faults;
    merged_faults.reserve(written.faults.size() + given.faults.size());
    merged_faults.insert(merged_faults.end(), written.faults.begin(), written.faults.end());
    merged_faults.insert(merged_faults.end(), given.faults.begin(), given.faults.end());
    intent.faults = std::move(merged_faults);
    if (!written.faults.empty())
    {
        origin.fields.emplace_back("faults");
    }
    return out;
}

} // namespace vehicle_sil::launch
