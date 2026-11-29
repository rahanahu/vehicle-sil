// SPDX-License-Identifier: MIT
//
// Pure value comparison and formatting helpers for scenarios (no YAML or Reader state). Internal.
#pragma once

#include "vehicle_sil/scenario/scenario.hpp"

#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::scenario::reader {

std::string number_text(double value);
const char* type_name(control::ValueType type);
double as_number(const control::Value& value);
std::string items_text(const std::vector<control::EnumItem>& items);
std::string range_text(const control::VariableInfo& info);
std::optional<Compare> compare_of(std::string_view key);

} // namespace vehicle_sil::scenario::reader
