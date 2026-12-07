// SPDX-License-Identifier: MIT
//
// Internal declarations shared between schema.cpp and schema_signal.cpp.
#pragma once

#include "internal.hpp"
#include "vehicle_sil/json/json_reader.hpp"

#include <cstdint>
#include <initializer_list>
#include <string>
#include <string_view>

namespace vehicle_sil::can_codec::detail {

[[nodiscard]] bool check_allowed_keys(const json::JsonObject& obj, std::string_view where,
                                      std::initializer_list<std::string_view> allowed, std::string& error);

[[nodiscard]] bool parse_int_range(const json::JsonValue& val, std::string_view where, std::int64_t lo,
                                   std::int64_t hi, std::int64_t& out, std::string& error);

[[nodiscard]] bool parse_selector(const json::JsonObject& obj, std::string_view where, std::uint32_t msg_length,
                                  SelectorDef& out, std::string& error);

[[nodiscard]] bool parse_signal(const json::JsonValue& val, std::string_view where, std::uint32_t msg_length,
                                SignalDef& out, std::string& error);

[[nodiscard]] bool validate_selector(const SelectorDef& sel, std::string_view where, std::uint32_t msg_length,
                                     std::string& error);

[[nodiscard]] bool validate_signal(const SignalDef& sig, std::string_view where, std::uint32_t msg_length,
                                   std::string& error);

} // namespace vehicle_sil::can_codec::detail
