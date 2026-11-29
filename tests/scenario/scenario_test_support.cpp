// SPDX-License-Identifier: MIT
#include "scenario_test_support.hpp"

#include <algorithm>
#include <cstddef>
#include <iterator>
#include <optional>
#include <utility>

namespace vehicle_sil::scenario::test {

using vehicle_sil::config::Finding;
using vehicle_sil::config::ParamSource;
using vehicle_sil::config::ParamValue;
using vehicle_sil::config::Severity;
using vehicle_sil::config::test::check_text;
using vehicle_sil::config::test::lines;
using namespace vehicle_sil::scenario::test::scenario_model;

ParamValue param(std::string name, std::string text, ParamSource source, bool quoted)
{
    ParamValue out;
    out.name = std::move(name);
    out.text = std::move(text);
    out.source = source;
    out.quoted = quoted;
    return out;
}

std::string params_text(const std::vector<ParamValue>& params)
{
    std::string out;
    for (const auto& p : params)
    {
        out += p.name + "=" + (p.quoted ? "\"" + p.text + "\"" : p.text) + " " + param_source_name(p.source) + "\n";
    }
    return out;
}

ScenarioCatalog catalog_without_boost()
{
    ScenarioCatalog c = catalog();
    c[0].absent = {"boost"};
    c[1].absent = {"boost"};
    return c;
}

std::string errors_only(const std::vector<Finding>& findings)
{
    std::vector<Finding> errors;
    std::copy_if(findings.begin(), findings.end(), std::back_inserter(errors),
                 [](const Finding& f) { return f.severity == Severity::Error; });
    return lines(errors);
}

std::string starts_of(const ScenarioRun& run)
{
    std::string out;
    for (const ScenarioStepRun& step : run.steps)
    {
        if (step.status != StepStatus::Skipped)
        {
            out += std::to_string(step.line) + ":" + time_text(step.start) + " ";
        }
    }
    return out;
}

std::string wave_findings(const std::string& steps, SimDuration body_step, SimDuration door_step)
{
    return lines(read_scenario(kHead + steps, catalog(body_step, door_step)).findings);
}

std::string applied(const World& world, const std::string& variable)
{
    std::string out;
    for (const std::string& entry : world.log)
    {
        const std::string head = variable + "=";
        if (entry.rfind(head, 0) == 0)
        {
            const std::size_t forAt = entry.find(" for ");
            out += entry.substr(head.size(), forAt - head.size()) + "@" + entry.substr(entry.rfind(' ') + 1) + " ";
        }
    }
    return out;
}

std::string one_result(const Scenario& s, const std::function<void(World&)>& setup)
{
    std::optional<std::string> first;
    for (const auto& [name, policy] : policies())
    {
        for (const bool reverse : {false, true})
        {
            World world;
            if (setup)
            {
                setup(world);
            }
            world.policy = policy;
            world.reverse = reverse;
            const std::string got = text_of(world.run(s));
            if (!first)
            {
                first = got;
            }
            check_text(got, *first, (name + (reverse ? ", the ECUs in reverse order" : "")).c_str());
        }
    }
    return *first;
}

} // namespace vehicle_sil::scenario::test
