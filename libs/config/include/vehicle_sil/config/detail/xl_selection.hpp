// SPDX-License-Identifier: MIT
#pragma once

#include "vehicle_sil/config/check.hpp"

#include <optional>
#include <span>

namespace vehicle_sil::config::detail {

/// Once any channel is pinned, every XL CAN connection needs a pin. Check before looking up
/// participants or bridges, when the network kind and the effective targets are both known.
[[nodiscard]] std::optional<Finding> xl_selection_problem(const SimulationConfig& config,
                                                          std::span<const ConnectRequest> requests, Os os = kThisOs);

} // namespace vehicle_sil::config::detail
