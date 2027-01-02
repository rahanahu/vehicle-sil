// SPDX-License-Identifier: MIT
#pragma once

#include "pcap_api.hpp"

#include <span>

namespace vehicle_sil::eth_link::detail {

/// A frame for this adapter's MAC, or an Ethernet broadcast ARP request for one of its IPv4 addresses.
[[nodiscard]] bool addressed_to_host(std::span<const std::uint8_t> frame, const PcapConnectionName& connection) noexcept;

/// Completes Windows IPv4/UDP offload placeholders in captures with this adapter's source MAC and IPv4.
void complete_host_checksums(std::span<std::uint8_t> frame, const PcapConnectionName& connection) noexcept;

} // namespace vehicle_sil::eth_link::detail
