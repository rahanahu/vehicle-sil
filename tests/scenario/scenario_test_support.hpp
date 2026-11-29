// SPDX-License-Identifier: MIT
//
// Shared helpers for the tests in tests/scenario/ (parameter builders, finding filters, applied
// write formatters, and policy-invariance runner).
#pragma once

#include "launch_test_util.hpp"
#include "scenario_model.hpp"
#include "test_harness.hpp"

#include "vehicle_sil/scenario/scenario.hpp"
#include "vehicle_sil/scenario/scenario_run.hpp"

#include <chrono>
#include <functional>
#include <string>
#include <vector>

namespace vehicle_sil::scenario::test {

config::ParamValue param(std::string name, std::string text, config::ParamSource source, bool quoted = false);

/// "name=text from", one per line.
std::string params_text(const std::vector<config::ParamValue>& params);

/// The catalog with Body.boost and Door.boost said to be absent.
ScenarioCatalog catalog_without_boost();

/// The errors alone (lines()), without the notes and the warnings.
std::string errors_only(const std::vector<config::Finding>& findings);

/// The starts of the steps that are not skipped, "line:start_ms" each.
std::string starts_of(const ScenarioRun& run);

/// The findings of a scenario's steps (after kHead), with Body and Door stepping as given.
std::string wave_findings(const std::string& steps,
                          SimDuration body_step = std::chrono::milliseconds{10},
                          SimDuration door_step = std::chrono::milliseconds{10});

/// What was applied to one variable, "value@time" each ("Body.level": "10@0 12@10 ").
std::string applied(const scenario_model::World& world, const std::string& variable);

/// Runs `s` with every policy() and both orders of the ECUs, and returns its one result (text_of):
/// a test fails if two of them differ.
std::string one_result(const Scenario& s, const std::function<void(scenario_model::World&)>& setup = {});

} // namespace vehicle_sil::scenario::test
