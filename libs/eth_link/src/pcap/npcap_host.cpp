// SPDX-License-Identifier: MIT
#include "npcap_host.hpp"

#include "vehicle_sil/eth_link/frame_filter.hpp"

#include <algorithm>
#include <iterator>

namespace vehicle_sil::eth_link::detail {
namespace {

std::uint16_t read_word(std::span<const std::uint8_t> bytes, std::size_t offset) noexcept
{
    return static_cast<std::uint16_t>((bytes[offset] << 8) | bytes[offset + 1]);
}

void write_word(std::span<std::uint8_t> bytes, std::size_t offset, std::uint16_t value) noexcept
{
    bytes[offset] = static_cast<std::uint8_t>(value >> 8);
    bytes[offset + 1] = static_cast<std::uint8_t>(value);
}

std::span<const std::uint8_t> ethernet_payload(std::span<const std::uint8_t> frame, std::uint16_t expected_type) noexcept
{
    std::size_t offset = 12; // EtherType or outermost VLAN tag
    for (int tags = 0; tags <= kMaxVlanTags && frame.size() >= offset + 2; ++tags, offset += 4)
    {
        const auto type = read_word(frame, offset);
        if (type == expected_type)
        {
            return frame.subspan(offset + 2);
        }
        if (std::find(std::begin(kDefaultVlanTpids), std::end(kDefaultVlanTpids), type) == std::end(kDefaultVlanTpids))
        {
            break;
        }
    }
    return {};
}

bool owns_ipv4(const PcapConnectionName& connection, std::span<const std::uint8_t, 4> address) noexcept
{
    return std::any_of(connection.ipv4_addresses.begin(), connection.ipv4_addresses.end(), [address](const auto& ip) {
        return std::equal(ip.begin(), ip.end(), address.begin());
    });
}

std::uint16_t folded_sum(std::span<const std::uint8_t> bytes, std::uint32_t sum = 0) noexcept
{
    for (; bytes.size() >= 2; bytes = bytes.subspan(2))
    {
        sum += read_word(bytes, 0);
    }
    if (!bytes.empty())
    {
        sum += static_cast<std::uint32_t>(bytes.front()) << 8;
    }
    while ((sum >> 16) != 0)
    {
        sum = (sum & 0xffff) + (sum >> 16);
    }
    return static_cast<std::uint16_t>(sum);
}

} // namespace

bool addressed_to_host(std::span<const std::uint8_t> frame, const PcapConnectionName& connection) noexcept
{
    const auto destination = destination_of(frame);
    if (destination && connection.hardware_address == destination)
    {
        return true;
    }
    // A SIL ECU starting an IPv4 conversation sends its ARP request to the broadcast MAC.
    // Only a request for an IP owned by this adapter goes to the Windows receive path.
    constexpr MacAddress broadcast{{255, 255, 255, 255, 255, 255}};
    if (destination != broadcast)
    {
        return false;
    }
    const auto arp = ethernet_payload(frame, 0x0806);
    constexpr std::array<std::uint8_t, 8> ethernet_ipv4_arp_request{0x00, 0x01, 0x08, 0x00, 6, 4, 0x00, 0x01};
    return arp.size() >= 28 && std::equal(ethernet_ipv4_arp_request.begin(), ethernet_ipv4_arp_request.end(), arp.begin()) &&
           std::equal(frame.begin() + 6, frame.begin() + 12, arp.begin() + 8) && owns_ipv4(connection, arp.subspan<24, 4>());
}

void complete_host_checksums(std::span<std::uint8_t> frame, const PcapConnectionName& connection) noexcept
{
    if (!connection.hardware_address || source_of(frame) != connection.hardware_address)
    {
        return;
    }
    const auto packet = ethernet_payload(frame, 0x0800);
    constexpr std::size_t ip_header_size = 20;
    constexpr std::size_t udp_header_size = 8;
    constexpr std::uint8_t udp_protocol = 17;
    // Plain IPv4 UDP only: IP options can change the pseudo-header destination, and fragments
    // and segmentation offload may not carry the whole datagram.
    if (packet.size() < ip_header_size + udp_header_size || packet[0] != 0x45 || packet[9] != udp_protocol ||
        (read_word(packet, 6) & 0xbfff) != 0 || !owns_ipv4(connection, packet.subspan<12, 4>()))
    {
        return;
    }
    const std::size_t ip_size = read_word(packet, 2);
    const std::size_t udp_size = read_word(packet, ip_header_size + 4);
    if (udp_size < udp_header_size || ip_size != ip_header_size + udp_size || packet.size() < ip_size)
    {
        return;
    }
    const auto ip = packet.first<ip_header_size>();
    const auto udp = packet.subspan(ip_header_size, udp_size);
    const auto pseudo = folded_sum(ip.subspan<12, 8>(), udp_protocol + static_cast<std::uint32_t>(udp_size));
    const auto udp_checksum = read_word(udp, 6);
    const bool possible_ip_offload = read_word(ip, 10) == 0;
    if (!possible_ip_offload && udp_checksum != pseudo)
    {
        return;
    }
    const auto ip_sum = folded_sum(ip);
    const bool udp_filled = udp_checksum == 0 || folded_sum(udp, pseudo) == 0xffff;
    const bool incomplete_ip = ip_sum != 0xffff && possible_ip_offload;
    const bool incomplete_udp = !udp_filled && udp_checksum == pseudo;
    // Windows initializes offloaded IPv4 to zero and UDP to the uncomplemented pseudo-header
    // sum. Preserve arbitrary bad checksums and IPv4 UDP's legal no-checksum value. The
    // source MAC and IP above identify local traffic when addresses on the test network are unique.
    if ((ip_sum != 0xffff && !incomplete_ip) || (!udp_filled && !incomplete_udp))
    {
        return;
    }
    auto writable = frame.last(packet.size());
    if (incomplete_ip)
    {
        write_word(writable, 10, static_cast<std::uint16_t>(~ip_sum));
    }
    if (incomplete_udp)
    {
        auto writable_udp = writable.subspan(ip_header_size, udp_size);
        write_word(writable_udp, 6, 0);
        const auto checksum = static_cast<std::uint16_t>(~folded_sum(writable_udp, pseudo));
        write_word(writable_udp, 6, checksum == 0 ? 0xffff : checksum);
    }
}

} // namespace vehicle_sil::eth_link::detail
