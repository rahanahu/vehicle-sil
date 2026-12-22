// SPDX-License-Identifier: MIT
//
// Run ID validation and instance-lifetime generation for ControlServer (internal).
#pragma once

#include <functional>
#include <string>
#include <string_view>

namespace vehicle_sil::control_grpc::detail {

/// Whether `run` is a valid non-empty Run ID: 1..128 bytes of printable ASCII without spaces
/// (0x21..0x7E).
[[nodiscard]] bool is_valid_run_id(std::string_view run) noexcept;

/// Generates one unique valid non-empty Run ID for a ControlServer instance.
/// Throws std::runtime_error if entropy generation or formatting fails.
[[nodiscard]] std::string generate_run_id();

/// Resolves the effective Run ID for ControlServer construction.
/// - Non-empty `explicit_run`: validated without calling `generator` (std::invalid_argument if
///   invalid; never auto-replaced) and returned verbatim.
/// - Empty `explicit_run`: invokes `generator` once, validates the generated ID is non-empty and
///   valid, and throws std::runtime_error if generation fails or produces an invalid ID.
[[nodiscard]] std::string resolve_run_id(std::string explicit_run,
                                         const std::function<std::string()>& generator = generate_run_id);

} // namespace vehicle_sil::control_grpc::detail
