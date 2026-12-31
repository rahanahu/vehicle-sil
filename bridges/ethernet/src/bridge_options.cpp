// SPDX-License-Identifier: MIT
#include "vehicle_sil/ethernet_bridge/bridge_options.hpp"

#include <charconv>
#include <cstdint>

namespace vehicle_sil::ethernet_bridge {
namespace {

std::vector<std::string_view> split_commas(std::string_view text)
{
    std::vector<std::string_view> items;
    std::size_t begin = 0;
    for (;;)
    {
        const auto comma = text.find(',', begin);
        items.push_back(text.substr(begin, comma == std::string_view::npos ? std::string_view::npos : comma - begin));
        if (comma == std::string_view::npos)
        {
            return items;
        }
        begin = comma + 1;
    }
}

/// "0x88b5" (1 to 4 hex digits after 0x, either case).
std::optional<std::uint16_t> parse_hex16(std::string_view text)
{
    if (text.size() < 3 || text.size() > 6 || text[0] != '0' || (text[1] != 'x' && text[1] != 'X'))
    {
        return std::nullopt;
    }
    std::uint16_t value = 0;
    const auto* const end = text.data() + text.size();
    const auto [ptr, ec] = std::from_chars(text.data() + 2, end, value, 16);
    if (ec != std::errc{} || ptr != end)
    {
        return std::nullopt;
    }
    return value;
}

std::vector<std::uint16_t> parse_hex_list(std::string_view option, std::string_view value, std::string_view what,
                                          std::string_view example)
{
    std::vector<std::uint16_t> values;
    for (const auto item : split_commas(value))
    {
        const auto parsed = parse_hex16(item);
        if (!parsed)
        {
            throw BridgeUsageError("invalid value for --" + std::string(option) + ": '" + std::string(value) + "': give " +
                                   std::string(what) + " as hex numbers with 0x, separated by commas, e.g. " +
                                   std::string(example));
        }
        values.push_back(*parsed);
    }
    return values;
}

std::vector<eth_link::MacAddress> parse_mac_list(std::string_view value)
{
    std::vector<eth_link::MacAddress> macs;
    for (const auto item : split_commas(value))
    {
        const auto parsed = eth_link::parse_mac_address(item);
        if (!parsed)
        {
            throw BridgeUsageError("invalid value for --src-mac: '" + std::string(value) +
                                   "': give MAC addresses as six hex bytes, separated by commas, e.g. "
                                   "02:00:00:00:00:01,02:00:00:00:00:02");
        }
        if (parsed->is_group())
        {
            throw BridgeUsageError("--src-mac " + std::string(item) +
                                   " is a group address: give the individual MAC addresses of the SIL Kit side");
        }
        macs.push_back(*parsed);
    }
    return macs;
}

std::size_t parse_size(std::string_view option, std::string_view text, std::size_t min, std::size_t max)
{
    std::size_t value = 0;
    const auto* const end = text.data() + text.size();
    const auto [ptr, ec] = std::from_chars(text.data(), end, value, 10);
    if (text.empty() || ec != std::errc{} || ptr != end || value < min || value > max)
    {
        throw BridgeUsageError("--" + std::string(option) + " must be between " + std::to_string(min) + " and " +
                               std::to_string(max) + ", got: " + std::string(text));
    }
    return value;
}

std::chrono::milliseconds parse_start_timeout(std::string_view text)
{
    std::uint64_t value = 0;
    const auto* const end = text.data() + text.size();
    const auto [ptr, ec] = std::from_chars(text.data(), end, value, 10);
    if (text.empty() || ec != std::errc{} || ptr != end || value == 0 || value > kMaxStartTimeoutMs)
    {
        throw BridgeUsageError("--start-timeout-ms must be between 1 and " + std::to_string(kMaxStartTimeoutMs) +
                               ", got: " + std::string(text));
    }
    return std::chrono::milliseconds(static_cast<std::chrono::milliseconds::rep>(value));
}

std::chrono::milliseconds parse_statistics_interval(std::string_view text)
{
    std::uint64_t value = 0;
    const auto* const end = text.data() + text.size();
    const auto [ptr, ec] = std::from_chars(text.data(), end, value, 10);
    if (text.empty() || ec != std::errc{} || ptr != end || value < kMinStatisticsIntervalMs || value > kMaxStatisticsIntervalMs)
    {
        throw BridgeUsageError("--stats-every-ms must be between " + std::to_string(kMinStatisticsIntervalMs) + " and " +
                               std::to_string(kMaxStatisticsIntervalMs) + ", got: " + std::string(text));
    }
    return std::chrono::milliseconds(static_cast<std::chrono::milliseconds::rep>(value));
}

} // namespace

std::string_view to_string(Backend backend) noexcept
{
    switch (backend)
    {
    case Backend::Tap: return "tap";
    case Backend::Packet: return "packet";
    case Backend::Npcap: return "npcap";
    case Backend::Pcap: return "pcap";
    }
    return "unknown";
}

std::optional<Backend> parse_backend(std::string_view text) noexcept
{
    for (const auto backend : {Backend::Tap, Backend::Packet, Backend::Npcap, Backend::Pcap})
    {
        if (text == to_string(backend))
        {
            return backend;
        }
    }
    return std::nullopt;
}

bool reaches_real_adapters(Backend backend) noexcept
{
    return backend != Backend::Tap;
}

std::string bridge_usage()
{
    return "usage:\n"
           "  vehicle_sil_ethernet_bridge --list-targets [--backend <backend>] [--json]\n"
           "  vehicle_sil_ethernet_bridge --registry-uri <silkit://host:port> --network <name>\n"
           "                              [--backend <backend>] [--interface <name>] [--host-interface <name>] [options]\n"
           "  vehicle_sil_ethernet_bridge --describe --network <name> [--backend <backend>]\n"
           "                              [--interface <name>] [--host-interface <name>] [options]\n"
           "\n"
           "Forwards Ethernet frames between a SIL Kit Ethernet network and one or both selected\n"
           "interfaces until Ctrl+C.\n"
           "\n"
           "  --list-targets           print the interfaces for the backend and exit: those of this computer\n"
           "                           for packet and tap, those the pcap library offers for npcap and pcap\n"
           "  --json                   with --list-targets: write the list as JSON to stdout (for programs)\n"
           "  --describe               write what the bridge is (its name and network) as JSON to stdout,\n"
           "                           as an ecu_main executable does for vehicle_sil_launch, and exit\n"
           "                           without opening the interface or joining SIL Kit\n"
           "  --registry-uri <uri>     SIL Kit registry\n"
           "  --name <name>            SIL Kit participant name (EthernetBridge)\n"
           "  --start-timeout-ms <ms>  how long to wait for the participant to run in SIL Kit (15000)\n"
           "  --stats-every-ms <ms>    also print the statistics line while running, at this interval\n"
           "                           where it changed, 100..3600000 (without it: once, when stopping)\n"
           "  --network <name>         SIL Kit Ethernet network (no default)\n"
           "  --backend <backend>      tap: a TAP device (Linux); packet: a network interface (Linux);\n"
           "                           npcap: a network adapter through Npcap (Windows);\n"
           "                           pcap: a network interface through libpcap (Linux).\n"
           "                           Default: packet on Linux, npcap on Windows\n"
           "  --interface <name>       external interface selected by --backend (see --list-targets)\n"
           "  --host-interface <name>  local host interface: Linux TAP or Windows Npcap adapter\n"
           "                           give at least one of --interface and --host-interface\n"
           "  --ethertype <hex>,...    pass only these EtherTypes (behind up to two VLAN tags), e.g. 0x88b5\n"
           "  --src-mac <mac>,...      pass only frames from these SIL Kit MAC addresses out, and only\n"
           "                           frames to them or to group addresses in\n"
           "  --all-frames             pass every frame. With packet, npcap and pcap, one of\n"
           "                           --ethertype, --src-mac and --all-frames is required\n"
           "  --vlan-tpid <hex>,...    the values that mark a VLAN tag (0x8100,0x88a8)\n"
           "  --max-frame-bytes <n>    drop longer frames, without FCS, 60..65535 (1522)\n"
           "  --promiscuous            receive frames to every address, or fail if the interface refuses\n"
           "                           (packet, npcap, pcap). Without it and --no-promiscuous: receive\n"
           "                           frames to every address where the interface accepts it, else\n"
           "                           go on without and say so\n"
           "  --no-promiscuous         receive only frames to the interface's own address and to group\n"
           "                           addresses (packet, npcap, pcap)\n"
           "  --tap-create             create the host TAP while the bridge runs (or --interface with --backend tap)\n"
           "  --no-mac-guard           turn off MAC learning and source conflict protection\n"
           "  --mac-table-size <n>     MAC addresses the rule remembers, 16..65536 (1024)\n"
           "  --help                   this text\n";
}

BridgeOptions parse_bridge_options(const std::vector<std::string_view>& args, std::optional<Backend> default_backend)
{
    BridgeOptions options;
    auto& filter = options.bridge.filter;
    std::string_view promiscuousGiven; // "--promiscuous" or "--no-promiscuous", whichever was given

    for (std::size_t i = 0; i < args.size(); ++i)
    {
        const std::string_view arg = args[i];
        if (arg == "--help" || arg == "-h")
        {
            options.help = true;
            return options;
        }
        if (arg == "--list-targets")
        {
            options.list_targets = true;
            continue;
        }
        if (arg == "--describe")
        {
            options.describe = true;
            continue;
        }
        if (arg == "--json")
        {
            options.json = true;
            continue;
        }
        if (arg == "--all-frames")
        {
            options.all_frames = true;
            continue;
        }
        if (arg == "--promiscuous" || arg == "--no-promiscuous")
        {
            const auto mode = arg == "--promiscuous" ? eth_link::Promiscuous::On : eth_link::Promiscuous::Off;
            if (!promiscuousGiven.empty() && promiscuousGiven != arg)
            {
                throw BridgeUsageError("--promiscuous and --no-promiscuous contradict each other: give one of them, or "
                                       "neither (the bridge then uses promiscuous mode where the interface accepts it)");
            }
            promiscuousGiven = arg;
            options.promiscuous = mode;
            continue;
        }
        if (arg == "--tap-create")
        {
            options.tap_create = true;
            continue;
        }
        if (arg == "--no-mac-guard")
        {
            options.bridge.mac_guard = false;
            continue;
        }
        if (arg.size() < 3 || arg.substr(0, 2) != "--")
        {
            throw BridgeUsageError("unexpected argument: " + std::string(arg) + " (options start with --; see --help)");
        }
        const std::string_view key = arg.substr(2);
        const bool known = key == "registry-uri" || key == "name" || key == "network" ||
                           key == "backend" || key == "interface" || key == "host-interface" || key == "ethertype" || key == "src-mac" ||
                           key == "vlan-tpid" || key == "max-frame-bytes" || key == "mac-table-size" ||
                           key == "start-timeout-ms" || key == "stats-every-ms";
        if (!known)
        {
            throw BridgeUsageError("unknown option: " + std::string(arg) + " (see --help)");
        }
        if (i + 1 >= args.size())
        {
            throw BridgeUsageError("missing value for " + std::string(arg));
        }
        const std::string_view value = args[++i];

        if (key == "registry-uri")
        {
            options.registry_uri = value;
        }
        else if (key == "name")
        {
            options.participant = value;
        }
        else if (key == "start-timeout-ms")
        {
            options.start_timeout = parse_start_timeout(value);
        }
        else if (key == "stats-every-ms")
        {
            options.statistics_interval = parse_statistics_interval(value);
        }
        else if (key == "network")
        {
            options.network = value;
        }
        else if (key == "backend")
        {
            options.backend = parse_backend(value);
            if (!options.backend)
            {
                throw BridgeUsageError("--backend must be tap, packet, npcap or pcap, got: " + std::string(value));
            }
        }
        else if (key == "interface")
        {
            if (value.empty())
            {
                throw BridgeUsageError("--interface must not be empty");
            }
            options.interface_name = value;
        }
        else if (key == "host-interface")
        {
            if (value.empty())
            {
                throw BridgeUsageError("--host-interface must not be empty");
            }
            options.host_interface_name = value;
        }
        else if (key == "ethertype")
        {
            const auto types = parse_hex_list(key, value, "EtherTypes", "0x88b5,0x0800");
            filter.ether_types.insert(filter.ether_types.end(), types.begin(), types.end());
        }
        else if (key == "src-mac")
        {
            const auto macs = parse_mac_list(value);
            filter.silkit_macs.insert(filter.silkit_macs.end(), macs.begin(), macs.end());
        }
        else if (key == "vlan-tpid")
        {
            filter.vlan_tpids = parse_hex_list(key, value, "tag identifiers", "0x8100,0x88a8");
        }
        else if (key == "max-frame-bytes")
        {
            filter.max_frame_bytes = parse_size(key, value, kMinMaxFrameBytes, kMaxMaxFrameBytes);
        }
        else // mac-table-size
        {
            options.bridge.mac_table_size = parse_size(key, value, kMinMacTableSize, kMaxMacTableSize);
        }
    }

    if (!options.backend)
    {
        options.backend = default_backend;
    }
    if (options.json && !options.list_targets)
    {
        throw BridgeUsageError("--json is for --list-targets: it writes the list as JSON");
    }
    if (options.list_targets)
    {
        if (options.describe)
        {
            throw BridgeUsageError("--describe and --list-targets exclude each other: give one of them");
        }
        return options;
    }
    if (options.registry_uri.empty() && !options.describe)
    {
        throw BridgeUsageError("missing --registry-uri: give the SIL Kit registry, e.g. --registry-uri silkit://127.0.0.1:8500");
    }
    if (options.network.empty())
    {
        throw BridgeUsageError("missing --network: name the SIL Kit Ethernet network to bridge (there is no default, so "
                               "that the bridge never joins a network by mistake)");
    }
    if (options.participant.empty())
    {
        throw BridgeUsageError("--name must not be empty");
    }
    if (!options.backend)
    {
        throw BridgeUsageError("missing --backend: choose tap, packet, npcap or pcap");
    }
    if (options.interface_name.empty() && options.host_interface_name.empty())
    {
        throw BridgeUsageError("give --interface or --host-interface (run --list-targets to see interfaces)");
    }
    if (!options.host_interface_name.empty())
    {
        options.host_backend = default_backend.value_or(*options.backend) == Backend::Npcap ? Backend::Npcap : Backend::Tap;
        if (options.interface_name == options.host_interface_name)
        {
            throw BridgeUsageError("--interface and --host-interface must name distinct interfaces");
        }
        if (!options.interface_name.empty() && options.backend == Backend::Tap)
        {
            throw BridgeUsageError("--backend tap already selects a host link: give only one TAP interface");
        }
    }
    const bool restricted = !filter.ether_types.empty() || !filter.silkit_macs.empty();
    if (options.all_frames && restricted)
    {
        throw BridgeUsageError("--all-frames passes every frame, so it cannot be combined with --ethertype or "
                               "--src-mac: keep one or the other");
    }
    const auto physicalBackend = options.interface_name.empty() ? std::nullopt : options.backend;
    const auto realBackend = physicalBackend && reaches_real_adapters(*physicalBackend) ? physicalBackend :
                             options.host_backend == Backend::Npcap ? options.host_backend : std::nullopt;
    if (realBackend && !options.all_frames && !restricted)
    {
        throw BridgeUsageError("--backend " + std::string(to_string(*realBackend)) +
                               " sends to a real adapter: say what may pass with --ethertype, --src-mac or --all-frames.");
    }
    if (options.tap_create && options.host_backend != Backend::Tap && physicalBackend != Backend::Tap)
    {
        throw BridgeUsageError("--tap-create needs --backend tap");
    }
    if (!promiscuousGiven.empty() && !realBackend)
    {
        throw BridgeUsageError(std::string(promiscuousGiven) +
                               " needs --backend packet, npcap or pcap: a TAP device gets every frame the OS sends to it "
                               "anyway");
    }
    return options;
}

} // namespace vehicle_sil::ethernet_bridge
