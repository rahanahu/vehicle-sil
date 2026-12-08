// SPDX-License-Identifier: MIT
#include "vehicle_sil/eth_link/os_links.hpp"

#include "linux_link.hpp"

#include <net/if.h>
#include <net/if_arp.h>

#include <fcntl.h>
#include <linux/if_tun.h>
#include <sys/socket.h>
#include <unistd.h>

#include <cerrno>
#include <cstdlib>
#include <string>

namespace vehicle_sil::eth_link {
namespace {

/// Whether /sys/class/net/<name>/tun_flags exists and has IFF_TAP set (needs no privilege).
bool is_tap_device(const std::string& name)
{
    if (name.empty() || name.find('/') != std::string::npos)
    {
        return false;
    }
    const std::string path = "/sys/class/net/" + name + "/tun_flags";
    const detail::Fd fd(::open(path.c_str(), O_RDONLY | O_CLOEXEC));
    if (!fd.valid())
    {
        return false;
    }
    char buffer[64];
    ssize_t bytes = 0;
    do
    {
        bytes = ::read(fd.get(), buffer, sizeof(buffer) - 1);
    } while (bytes < 0 && errno == EINTR);
    if (bytes <= 0)
    {
        return false;
    }
    buffer[bytes] = '\0';
    errno = 0;
    char* end = nullptr;
    const unsigned long flags = std::strtoul(buffer, &end, 0);
    if (end == buffer || errno == ERANGE)
    {
        return false;
    }
    return (flags & IFF_TAP) != 0;
}

} // namespace

bool has_os_links() noexcept
{
    return true;
}

bool packet_socket_permitted() noexcept
{
    const int fd = ::socket(AF_PACKET, SOCK_RAW | SOCK_CLOEXEC, 0);
    if (fd >= 0)
    {
        ::close(fd);
        return true;
    }
    const int error = errno;
    return error != EPERM && error != EACCES;
}

std::vector<InterfaceInfo> list_interfaces()
{
    std::vector<InterfaceInfo> interfaces;
    for (auto& name : detail::interface_names())
    {
        const auto state = detail::interface_state(name);
        if (!state)
        {
            continue; // removed since the names were read
        }
        InterfaceInfo info;
        info.name = std::move(name);
        info.link_type = state->link_type;
        info.ethernet = state->link_type == ARPHRD_ETHER;
        info.up = (state->flags & IFF_UP) != 0;
        info.carrier = state->carrier;
        info.tap = is_tap_device(info.name);
        interfaces.push_back(std::move(info));
    }
    return interfaces;
}

} // namespace vehicle_sil::eth_link
