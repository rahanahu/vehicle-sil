// SPDX-License-Identifier: MIT
//
// What vehicle-sil reads from a SIL Kit registry URI, and the variable that opens the listen address
// of a participant. Header only and without SIL Kit (vehicle_sil::sim_base), so that the code that
// checks a configuration can use it without linking vehicle_sil::core.
#pragma once

#include <algorithm>
#include <array>
#include <cctype>
#include <charconv>
#include <cstddef>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <system_error>
#include <vector>

namespace vehicle_sil {

/// The environment variable that makes the participants of a process listen on every address
/// even when their registry URI is a loopback address: "1" does, "0", empty or not set does not;
/// any other value is an error (std::invalid_argument when a participant is made). For a registry
/// that other computers reach although this computer's participants connect to it at a loopback
/// address: vehicle_sil_launch run with registry_uri silkit://0.0.0.0:<port> sets it to 1 for the
/// participants it starts (and to 0 when the registry is on a loopback address). Without it, the
/// participants of the other computers are given this computer's loopback acceptors and try them on
/// their own loopback address, where another program may answer: the join then fails.
inline constexpr std::string_view kListenOnNetworkVariable = "VEHICLE_SIL_LISTEN_ON_NETWORK";

/// Internal launcher-to-participant environment variable (POSIX only): absolute path of a
/// per-run directory for local-domain acceptor sockets (`vsil-<16hex>.silkit`). Ignored if
/// unset, empty, not an existing writable absolute directory, or too long for sockaddr_un::sun_path.
inline constexpr std::string_view kSocketDirectoryVariable = "VEHICLE_SIL_SOCKET_DIR";

/// Internal launcher-to-participant environment variable: "1" iff RunParticipants provisioned a
/// dedicated cooperative-stop stdin pipe for this managed autonomous standard ECU; "0" otherwise.
/// Read exclusively by ecu_main() (cleared immediately on startup so descendants do not inherit
/// it), never by direct public Simulation(SilKitOptions) callers.
inline constexpr std::string_view kCooperativeStopStdinVariable = "VEHICLE_SIL_COOPERATIVE_STOP_STDIN";

namespace registry_uri_detail {

/// The host of "silkit://<host>:<port>...", without the brackets of an IPv6 address; empty if
/// `uri` is not of that form.
inline std::string_view registry_host(std::string_view uri) noexcept
{
    constexpr std::string_view scheme = "silkit://";
    if (uri.substr(0, scheme.size()) != scheme)
    {
        return {};
    }
    uri.remove_prefix(scheme.size());
    if (!uri.empty() && uri.front() == '[')
    {
        const auto end = uri.find(']');
        return end == std::string_view::npos ? std::string_view{} : uri.substr(1, end - 1);
    }
    return uri.substr(0, uri.find_first_of(":/"));
}

inline bool equals_ignoring_case(std::string_view a, std::string_view b) noexcept
{
    return a.size() == b.size() && std::equal(a.begin(), a.end(), b.begin(), [](char x, char y) {
               return std::tolower(static_cast<unsigned char>(x)) == std::tolower(static_cast<unsigned char>(y));
           });
}

/// An IPv4 address in one of the numeric forms that inet_aton() and getaddrinfo() read: one to four
/// parts, each decimal, octal (leading 0) or hexadecimal (0x), the last one filling the rest
/// ("127.1" is 127.0.0.1, "2130706433" too). Empty if `host` is not one.
inline std::optional<std::uint32_t> parse_ipv4(std::string_view host) noexcept
{
    std::uint64_t parts[4] = {};
    std::size_t count = 0;
    while (true)
    {
        if (count == 4)
        {
            return std::nullopt;
        }
        const auto dot = host.find('.');
        std::string_view part = host.substr(0, dot);
        int base = 10;
        if (part.size() > 1 && part[0] == '0' && (part[1] == 'x' || part[1] == 'X'))
        {
            base = 16;
            part.remove_prefix(2);
        }
        else if (part.size() > 1 && part[0] == '0')
        {
            base = 8;
            part.remove_prefix(1);
        }
        std::uint64_t value = 0;
        const auto [end, error] = std::from_chars(part.data(), part.data() + part.size(), value, base);
        if (part.empty() || error != std::errc{} || end != part.data() + part.size() || value > 0xFFFFFFFFULL)
        {
            return std::nullopt;
        }
        parts[count++] = value;
        if (dot == std::string_view::npos)
        {
            break;
        }
        host.remove_prefix(dot + 1);
    }
    std::uint64_t address = 0;
    for (std::size_t i = 0; i + 1 < count; ++i)
    {
        if (parts[i] > 255)
        {
            return std::nullopt;
        }
        address |= parts[i] << (8 * (3 - i));
    }
    const std::uint64_t last = parts[count - 1];
    if (last > (0xFFFFFFFFULL >> (8 * (count - 1))))
    {
        return std::nullopt;
    }
    return static_cast<std::uint32_t>(address | last);
}

/// The groups of an IPv6 address in text form ("::1", "0:0:0:0:0:0:0:1", "::ffff:127.0.0.1"; a zone
/// "%..." is left out). Empty if `host` is not one.
inline std::optional<std::array<std::uint16_t, 8>> parse_ipv6(std::string_view host)
{
    host = host.substr(0, host.find('%'));
    // The groups of one side of "::"; a dotted IPv4 address may end the address.
    const auto groups_of = [](std::string_view text, bool last, std::vector<std::uint16_t>& out) {
        if (text.empty())
        {
            return true;
        }
        while (true)
        {
            const auto colon = text.find(':');
            const std::string_view part = text.substr(0, colon);
            if (colon == std::string_view::npos && last && part.find('.') != std::string_view::npos)
            {
                if (std::count(part.begin(), part.end(), '.') != 3)
                {
                    return false;
                }
                const auto v4 = parse_ipv4(part);
                if (!v4)
                {
                    return false;
                }
                out.push_back(static_cast<std::uint16_t>(*v4 >> 16));
                out.push_back(static_cast<std::uint16_t>(*v4 & 0xFFFF));
                return true;
            }
            unsigned value = 0;
            const auto [end, error] = std::from_chars(part.data(), part.data() + part.size(), value, 16);
            if (part.empty() || part.size() > 4 || error != std::errc{} || end != part.data() + part.size())
            {
                return false;
            }
            out.push_back(static_cast<std::uint16_t>(value));
            if (colon == std::string_view::npos)
            {
                return true;
            }
            text.remove_prefix(colon + 1);
        }
    };
    std::vector<std::uint16_t> head;
    std::vector<std::uint16_t> tail;
    const auto gap = host.find("::");
    if (gap == std::string_view::npos)
    {
        if (!groups_of(host, true, head) || head.size() != 8)
        {
            return std::nullopt;
        }
    }
    else if (host.find("::", gap + 1) != std::string_view::npos || !groups_of(host.substr(0, gap), false, head) ||
             !groups_of(host.substr(gap + 2), true, tail) || head.size() + tail.size() > 7)
    {
        return std::nullopt;
    }
    std::array<std::uint16_t, 8> groups{};
    std::copy(head.begin(), head.end(), groups.begin());
    std::copy(tail.begin(), tail.end(), groups.end() - static_cast<std::ptrdiff_t>(tail.size()));
    return groups;
}

/// ::1.
inline bool is_ipv6_loopback(const std::array<std::uint16_t, 8>& groups) noexcept
{
    return std::all_of(groups.begin(), groups.end() - 1, [](std::uint16_t g) { return g == 0; }) && groups[7] == 1;
}

} // namespace registry_uri_detail

/// Whether `registry_uri` (silkit://<host>:<port>...) names its host by a loopback address: an IPv4
/// address in 127.0.0.0/8 in any numeric form that getaddrinfo() reads ("127.0.0.1", "127.1"),
/// ::1 in any IPv6 form ([::1], [0:0:0:0:0:0:0:1]), 127.x.x.x mapped to IPv6
/// ([::ffff:127.0.0.1]), or localhost (any case, also "localhost."). Other names are not resolved:
/// they count as not loopback.
[[nodiscard]] inline bool is_loopback_registry_uri(std::string_view registry_uri)
{
    std::string_view host = registry_uri_detail::registry_host(registry_uri);
    if (host.find(':') != std::string_view::npos)
    {
        // ::1, or 127.x.x.x mapped to IPv6 (::ffff:127.0.0.1).
        const auto v6 = registry_uri_detail::parse_ipv6(host);
        return v6 && (registry_uri_detail::is_ipv6_loopback(*v6) || (std::all_of(v6->begin(), v6->begin() + 5, [](std::uint16_t g) { return g == 0; }) &&
                                                (*v6)[5] == 0xFFFF && ((*v6)[6] >> 8) == 127));
    }
    if (const auto v4 = registry_uri_detail::parse_ipv4(host))
    {
        return (*v4 >> 24) == 127;
    }
    if (!host.empty() && host.back() == '.')
    {
        host.remove_suffix(1); // the root of the names: "localhost." is "localhost"
    }
    return registry_uri_detail::equals_ignoring_case(host, "localhost");
}

/// Validates `--external-registry <uri>`: must be `silkit://<loopback-host>:<port>` with port 1..65535
/// and no path, query, fragment or control characters. Empty string when valid, else a diagnostic message.
[[nodiscard]] inline std::string external_registry_uri_error(std::string_view uri)
{
    const auto format_error = [uri]() {
        return "--external-registry must be silkit://<loopback-host>:<port> with a port from 1 to 65535 and no path "
               "(e.g. silkit://127.0.0.1:8500 or silkit://localhost:8500), not '" +
               std::string(uri) + "'";
    };
    constexpr std::string_view kScheme = "silkit://";
    if (uri.substr(0, kScheme.size()) != kScheme)
    {
        return format_error();
    }
    const std::string_view rest = uri.substr(kScheme.size());
    const bool plain = std::none_of(rest.begin(), rest.end(), [](char c) {
        const auto u = static_cast<unsigned char>(c);
        return u <= 0x20 || u == 0x7F || c == '/' || c == '?' || c == '#' || c == '@';
    });
    if (!plain)
    {
        return format_error();
    }
    std::string_view port_part;
    if (!rest.empty() && rest.front() == '[')
    {
        const auto close = rest.find(']');
        if (close == std::string_view::npos || close <= 1 || close + 2 > rest.size() || rest[close + 1] != ':')
        {
            return format_error();
        }
        const std::string_view host_part = rest.substr(1, close - 1);
        if (host_part.find('%') != std::string_view::npos || !registry_uri_detail::parse_ipv6(host_part))
        {
            return format_error();
        }
        port_part = rest.substr(close + 2);
    }
    else
    {
        const auto colon = rest.find(':');
        if (colon == std::string_view::npos || colon == 0 || rest.find(':', colon + 1) != std::string_view::npos)
        {
            return format_error();
        }
        const std::string_view host_part = rest.substr(0, colon);
        if (host_part.find_first_of("[]") != std::string_view::npos)
        {
            return format_error();
        }
        port_part = rest.substr(colon + 1);
    }
    int port = 0;
    const bool valid_port = !port_part.empty() && port_part.front() != '0' &&
                            std::all_of(port_part.begin(), port_part.end(),
                                        [](char c) { return c >= '0' && c <= '9'; }) &&
                            std::from_chars(port_part.data(), port_part.data() + port_part.size(), port).ptr ==
                                port_part.data() + port_part.size() &&
                            port >= 1 && port <= 65535;
    if (!valid_port)
    {
        return format_error();
    }
    if (!is_loopback_registry_uri(uri))
    {
        return "--external-registry must name a loopback address on this computer (e.g. silkit://127.0.0.1:8500 or "
               "silkit://localhost:8500), not '" +
               std::string(uri) + "'";
    }
    return {};
}

[[nodiscard]] inline bool is_valid_external_registry_uri(std::string_view uri)
{
    return external_registry_uri_error(uri).empty();
}

namespace registry_uri_detail {

/// Strict 4-octet decimal IPv4 loopback check (`127.a.b.c`, no octal/hex/leading zeros) for shorthand URIs.
inline bool is_canonical_ipv4_loopback(std::string_view host) noexcept
{
    std::uint32_t octets[4] = {};
    for (std::size_t i = 0; i < 4; ++i)
    {
        const auto dot = host.find('.');
        if ((i < 3 && dot == std::string_view::npos) || (i == 3 && dot != std::string_view::npos))
        {
            return false;
        }
        const std::string_view part = host.substr(0, dot);
        if (part.empty() || part.size() > 3 || (part.size() > 1 && part.front() == '0') ||
            !std::all_of(part.begin(), part.end(), [](char c) { return c >= '0' && c <= '9'; }))
        {
            return false;
        }
        std::uint32_t val = 0;
        const auto [end, ec] = std::from_chars(part.data(), part.data() + part.size(), val, 10);
        if (ec != std::errc{} || end != part.data() + part.size() || val > 255u)
        {
            return false;
        }
        octets[i] = val;
        if (i < 3)
        {
            host.remove_prefix(dot + 1);
        }
    }
    return octets[0] == 127u;
}

} // namespace registry_uri_detail

/// Normalizes loopback shorthand registry URIs (`127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>`,
/// and `:<port>` -> `silkit://127.0.0.1:<port>`) into canonical `silkit://<loopback-host>:<port>` form.
/// Non-loopback hosts, explicit schemes other than `silkit://`, paths/queries/fragments/userinfo, bad ports,
/// and control/whitespace characters are returned unchanged so `external_registry_uri_error()` rejects them.
[[nodiscard]] inline std::string normalize_loopback_registry_uri(std::string_view uri)
{
    if (uri.empty() || uri.find("://") != std::string_view::npos)
    {
        return std::string(uri);
    }
    const bool clean = std::none_of(uri.begin(), uri.end(), [](char c) {
        const auto u = static_cast<unsigned char>(c);
        return u <= 0x20 || u == 0x7F || c == '/' || c == '?' || c == '#' || c == '@';
    });
    if (!clean)
    {
        return std::string(uri);
    }
    std::string candidate;
    if (uri.front() == ':')
    {
        if (uri.find(':', 1) != std::string_view::npos)
        {
            return std::string(uri);
        }
        candidate = "silkit://127.0.0.1";
        candidate.append(uri);
    }
    else
    {
        if (uri.front() != '[')
        {
            const auto colon = uri.find(':');
            if (colon == std::string_view::npos || colon == 0 || uri.find(':', colon + 1) != std::string_view::npos)
            {
                return std::string(uri);
            }
            std::string_view host = uri.substr(0, colon);
            std::string_view trimmed = (!host.empty() && host.back() == '.') ? host.substr(0, host.size() - 1) : host;
            if (!registry_uri_detail::equals_ignoring_case(trimmed, "localhost") &&
                !registry_uri_detail::is_canonical_ipv4_loopback(host))
            {
                return std::string(uri);
            }
        }
        candidate = "silkit://";
        candidate.append(uri);
    }
    if (!external_registry_uri_error(candidate).empty())
    {
        return std::string(uri);
    }
    return candidate;
}

} // namespace vehicle_sil
