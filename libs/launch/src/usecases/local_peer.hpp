// SPDX-License-Identifier: MIT
#pragma once

#include "usecases/check_describe.hpp"

#include <functional>

namespace vehicle_sil::launch::detail {

/// The caller selects a file inside its allowed root. Check its canonical absolute
/// path and exact bytes before parsing. No executable resolution or process here.
[[nodiscard]] std::optional<config::ParticipantConfig> read_approved_peer(
    const std::string& resolved_path, const std::string& sha256, std::vector<config::Finding>& findings);

/// Called after resolution and identity capture, immediately before live --describe.
/// The caller checks its own policy (e.g. the configured executable pair and cwd).
/// Missing or refused approval never invokes the describe source.
using PeerApproval = std::function<bool(const std::filesystem::path&, const ExecutableIdentity&)>;
[[nodiscard]] SingleDescribeOutcome describe_approved_peer(const config::ParticipantConfig& peer,
                                                           const std::filesystem::path& default_base,
                                                           const DescribeSource& describe,
                                                           const PeerApproval& approve);

} // namespace vehicle_sil::launch::detail
