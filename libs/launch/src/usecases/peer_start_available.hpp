// SPDX-License-Identifier: MIT
#pragma once

#include <string>
#include <vector>

namespace vehicle_sil::launch {

class PeerControlOps;

namespace detail {

/// True only for live Launch operations on a Run eligible for a local CAN peer.
/// This snapshot reserves nothing. Start still validates the selected definition and buses.
[[nodiscard]] bool local_peer_start_available(const PeerControlOps& ops);

[[nodiscard]] std::vector<std::string> accepted_local_definitions(const PeerControlOps& ops);

} // namespace detail
} // namespace vehicle_sil::launch
