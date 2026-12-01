// SPDX-License-Identifier: MIT
//
// Shared "did you mean" suggestion helpers for unknown-participant and dotless variable names
// against a ScenarioCatalog (used by scenario_values.cpp and scenario_check.cpp). Internal.
#pragma once

#include "vehicle_sil/scenario/scenario.hpp"

#include <string>
#include <string_view>

namespace vehicle_sil::scenario::detail {

/// Formats a hint clause for a variable reference `<participant>.<name>` (`text`) whose
/// `participant` does not exist in `catalog`. Only suggests real `<participant>.<variable>`
/// candidates (handling omitted participant prefixes such as `engine.throttle` ->
/// `Engine.engine.throttle`), falling back to listing the configuration's participants.
/// When `allow_absent` is true (scenarios), variables explicitly declared `absent` on active
/// participants are also eligible candidates; when false (`--record`), absent variables are
/// excluded because recording rejects them.
[[nodiscard]] std::string unknown_participant_hint(const ScenarioCatalog& catalog, std::string_view text,
                                                   std::string_view participant, std::string_view name,
                                                   bool allow_absent = true);

/// Returns a "did you mean ..." clause when a dotless reference `text` matches a real variable
/// name of one or more usable participants in `catalog`, or empty when none matches.
[[nodiscard]] std::string missing_dot_variable_hint(const ScenarioCatalog& catalog, std::string_view text,
                                                    bool allow_absent = true);

} // namespace vehicle_sil::scenario::detail
