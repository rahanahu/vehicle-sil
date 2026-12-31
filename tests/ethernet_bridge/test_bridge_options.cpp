// SPDX-License-Identifier: MIT
//
// The bridge's command line: what it accepts, and the exact message for each mistake.
#include "check_text.hpp"
#include "test_harness.hpp"

#include "vehicle_sil/ethernet_bridge/bridge_options.hpp"

#include <chrono>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace {

using namespace vehicle_sil::ethernet_bridge;
using Args = std::vector<std::string_view>;

/// `default_backend`: what the executable gives (none: an OS where no backend works).
BridgeOptions parse(Args args, std::optional<Backend> default_backend = std::nullopt)
{
    return parse_bridge_options(args, default_backend);
}

/// The message of the BridgeUsageError `args` cause ("" if none).
std::string usage_error(Args args, std::optional<Backend> default_backend = std::nullopt)
{
    try
    {
        (void)parse(std::move(args), default_backend);
    }
    catch (const BridgeUsageError& e)
    {
        return e.what();
    }
    return "";
}

/// The arguments every bridge needs, before the ones a test adds.
Args with(Args extra, std::string_view backend = "tap")
{
    Args args = {"--registry-uri", "silkit://127.0.0.1:8500", "--network", "ETH1", "--backend", backend, "--interface", "vsil0"};
    args.insert(args.end(), extra.begin(), extra.end());
    return args;
}

} // namespace

TEST_CASE(options_minimal_tap_bridge_passes_every_frame)
{
    const auto o = parse(with({}));
    CHECK(!o.help);
    CHECK(!o.list_targets);
    CHECK_TEXT(o.registry_uri, "silkit://127.0.0.1:8500");
    CHECK_TEXT(o.network, "ETH1");
    CHECK_TEXT(o.participant, "EthernetBridge");
    CHECK(o.backend == Backend::Tap);
    CHECK_TEXT(o.interface_name, "vsil0");
    CHECK(o.bridge.mac_guard);
    CHECK_EQ(o.bridge.mac_table_size, std::size_t{1024});
    CHECK(o.bridge.filter.ether_types.empty());
    CHECK(o.bridge.filter.silkit_macs.empty());
    CHECK_EQ(o.bridge.filter.max_frame_bytes, std::size_t{1522});
    CHECK(o.bridge.filter.vlan_tpids == (std::vector<std::uint16_t>{0x8100, 0x88A8}));
    CHECK(o.promiscuous == vehicle_sil::eth_link::Promiscuous::Auto);
    CHECK(!o.tap_create);
}

TEST_CASE(options_every_option)
{
    const auto o = parse(with({"--name", "Gateway", "--ethertype", "0x88B5,0x0800", "--ethertype", "0x0806",
                               "--src-mac", "02:00:00:00:00:01,02-00-00-00-00-02", "--vlan-tpid", "0x9100",
                               "--max-frame-bytes", "9018", "--mac-table-size", "4096", "--no-mac-guard",
                               "--promiscuous"},
                              "packet"));
    CHECK_TEXT(o.participant, "Gateway");
    CHECK(o.backend == Backend::Packet);
    CHECK(o.bridge.filter.ether_types == (std::vector<std::uint16_t>{0x88B5, 0x0800, 0x0806}));
    CHECK_EQ(o.bridge.filter.silkit_macs.size(), std::size_t{2});
    CHECK_TEXT(vehicle_sil::eth_link::to_string(o.bridge.filter.silkit_macs.at(1)), "02:00:00:00:00:02");
    CHECK(o.bridge.filter.vlan_tpids == (std::vector<std::uint16_t>{0x9100}));
    CHECK_EQ(o.bridge.filter.max_frame_bytes, std::size_t{9018});
    CHECK_EQ(o.bridge.mac_table_size, std::size_t{4096});
    CHECK(!o.bridge.mac_guard);
    CHECK(o.promiscuous == vehicle_sil::eth_link::Promiscuous::On);

    const auto all = parse(with({"--all-frames"}, "npcap"));
    CHECK(all.all_frames);
    CHECK(parse(with({"--tap-create"})).tap_create);
}

TEST_CASE(options_help_and_list_targets_need_nothing_else)
{
    CHECK(parse({"--help"}).help);
    CHECK(parse({"--network", "ETH1", "-h"}).help);
    const auto list = parse({"--list-targets"});
    CHECK(list.list_targets);
    CHECK(!list.backend.has_value());
    CHECK(parse({"--list-targets", "--backend", "pcap"}).backend == Backend::Pcap);
    CHECK(bridge_usage().find("--ethertype <hex>,...") != std::string::npos);
}

TEST_CASE(options_backends)
{
    CHECK_TEXT(to_string(Backend::Npcap), "npcap");
    CHECK(parse_backend("pcap") == Backend::Pcap);
    CHECK(!parse_backend("TAP").has_value());
    CHECK(!reaches_real_adapters(Backend::Tap));
    CHECK(reaches_real_adapters(Backend::Packet));
    CHECK(reaches_real_adapters(Backend::Npcap));
    CHECK(reaches_real_adapters(Backend::Pcap));
}

TEST_CASE(options_a_real_adapter_needs_to_be_told_what_may_pass)
{
    CHECK_TEXT(usage_error(with({}, "npcap")),
               "--backend npcap sends to a real adapter: say what may pass with --ethertype, --src-mac or --all-frames.");
    CHECK_TEXT(usage_error(with({}, "packet")),
               "--backend packet sends to a real adapter: say what may pass with --ethertype, --src-mac or --all-frames.");
    CHECK_TEXT(usage_error(with({"--ethertype", "0x88b5"}, "pcap")), "");
    CHECK_TEXT(usage_error(with({"--src-mac", "02:00:00:00:00:01"}, "pcap")), "");
    CHECK_TEXT(usage_error(with({"--all-frames", "--ethertype", "0x88b5"}, "packet")),
               "--all-frames passes every frame, so it cannot be combined with --ethertype or --src-mac: keep one or "
               "the other");
}

TEST_CASE(options_missing_required_values)
{
    CHECK_TEXT(usage_error({"--network", "ETH1", "--backend", "tap", "--interface", "vsil0"}),
               "missing --registry-uri: give the SIL Kit registry, e.g. --registry-uri silkit://127.0.0.1:8500");
    CHECK_TEXT(usage_error({"--registry-uri", "silkit://127.0.0.1:8500", "--backend", "tap", "--interface", "vsil0"}),
               "missing --network: name the SIL Kit Ethernet network to bridge (there is no default, so that the "
               "bridge never joins a network by mistake)");
    CHECK_TEXT(usage_error({"--registry-uri", "silkit://127.0.0.1:8500", "--network", "ETH1", "--interface", "vsil0"}),
               "missing --backend: choose tap, packet, npcap or pcap");
    CHECK_TEXT(usage_error({"--registry-uri", "silkit://127.0.0.1:8500", "--network", "ETH1", "--backend", "tap"}),
               "give --interface or --host-interface (run --list-targets to see interfaces)");
    CHECK_TEXT(usage_error(with({"--name", ""})), "--name must not be empty");
    CHECK_TEXT(usage_error(with({"--interface"})), "missing value for --interface");
}

TEST_CASE(options_bad_values)
{
    CHECK_TEXT(usage_error(with({"--backend", "wpcap"})), "--backend must be tap, packet, npcap or pcap, got: wpcap");
    CHECK_TEXT(usage_error(with({"--ethertype", "88b5"})),
               "invalid value for --ethertype: '88b5': give EtherTypes as hex numbers with 0x, separated by commas, "
               "e.g. 0x88b5,0x0800");
    for (const std::string_view bad : {"0x", "0x10000", "0x88b5,", "0xg", "0x88b5;0x0800"})
    {
        CHECK(usage_error(with({"--ethertype", bad})).starts_with("invalid value for --ethertype"));
    }
    CHECK_TEXT(usage_error(with({"--vlan-tpid", "8100"})),
               "invalid value for --vlan-tpid: '8100': give tag identifiers as hex numbers with 0x, separated by "
               "commas, e.g. 0x8100,0x88a8");
    CHECK_TEXT(usage_error(with({"--src-mac", "02:00:00:00:01"})),
               "invalid value for --src-mac: '02:00:00:00:01': give MAC addresses as six hex bytes, separated by "
               "commas, e.g. 02:00:00:00:00:01,02:00:00:00:00:02");
    CHECK_TEXT(usage_error(with({"--src-mac", "02:00:00:00:00:01,ff:ff:ff:ff:ff:ff"})),
               "--src-mac ff:ff:ff:ff:ff:ff is a group address: give the individual MAC addresses of the SIL Kit side");
    CHECK_TEXT(usage_error(with({"--max-frame-bytes", "59"})), "--max-frame-bytes must be between 60 and 65535, got: 59");
    CHECK_TEXT(usage_error(with({"--max-frame-bytes", "1.5k"})),
               "--max-frame-bytes must be between 60 and 65535, got: 1.5k");
    CHECK_TEXT(usage_error(with({"--mac-table-size", "70000"})),
               "--mac-table-size must be between 16 and 65536, got: 70000");
}

TEST_CASE(options_selects_host_only_and_dual_interfaces)
{
    const Args hostOnly = {"--registry-uri", "silkit://127.0.0.1:8500", "--network", "ETH1", "--host-interface", "vsil0"};
    const auto linuxHost = parse(hostOnly, Backend::Packet);
    CHECK(linuxHost.interface_name.empty());
    CHECK_TEXT(linuxHost.host_interface_name, "vsil0");
    CHECK(linuxHost.host_backend == Backend::Tap);
    CHECK_TEXT(usage_error(hostOnly, Backend::Npcap),
               "--backend npcap sends to a real adapter: say what may pass with --ethertype, --src-mac or --all-frames.");
    auto windowsArgs = hostOnly;
    windowsArgs.push_back("--all-frames");
    CHECK(parse(windowsArgs, Backend::Npcap).host_backend == Backend::Npcap);

    const auto dual = parse(with({"--host-interface", "local0", "--tap-create", "--all-frames"}, "packet"), Backend::Packet);
    CHECK(dual.backend == Backend::Packet);
    CHECK(dual.host_backend == Backend::Tap);
    CHECK_TEXT(dual.interface_name, "vsil0");
    CHECK_TEXT(dual.host_interface_name, "local0");
    CHECK(dual.tap_create);
    CHECK_TEXT(usage_error(with({"--host-interface", "vsil1"})),
               "--backend tap already selects a host link: give only one TAP interface");
    auto emptyPrimary = hostOnly;
    emptyPrimary.insert(emptyPrimary.end(), {"--interface", ""});
    CHECK_TEXT(usage_error(emptyPrimary, Backend::Packet), "--interface must not be empty");
    CHECK_TEXT(usage_error(with({"--host-interface", "vsil0"})), "--interface and --host-interface must name distinct interfaces");
}

TEST_CASE(options_combinations_that_do_not_apply)
{
    CHECK_TEXT(usage_error(with({"--tap-create", "--all-frames"}, "packet")), "--tap-create needs --backend tap");
    CHECK_TEXT(usage_error(with({"--promiscuous"})),
               "--promiscuous needs --backend packet, npcap or pcap: a TAP device gets every frame the OS sends to it "
               "anyway");
    CHECK_TEXT(usage_error(with({"--no-promiscuous"})),
               "--no-promiscuous needs --backend packet, npcap or pcap: a TAP device gets every frame the OS sends to it "
               "anyway");
}

TEST_CASE(options_unknown_and_unexpected_arguments)
{
    CHECK_TEXT(usage_error(with({"--xl-channel", "1"})), "unknown option: --xl-channel (see --help)");
    CHECK_TEXT(usage_error(with({"--participant", "EthBridge"})), "unknown option: --participant (see --help)");
    CHECK_TEXT(usage_error({"--list-interfaces"}), "unknown option: --list-interfaces (see --help)");
    CHECK_TEXT(usage_error(with({"eth0"})), "unexpected argument: eth0 (options start with --; see --help)");
}

TEST_CASE(options_name_is_the_participant_name)
{
    CHECK_TEXT(parse(with({"--name", "EthBridge"})).participant, "EthBridge");
    CHECK_TEXT(usage_error(with({"--name", ""})), "--name must not be empty");
}

TEST_CASE(options_start_timeout_is_how_long_the_start_may_take)
{
    CHECK(parse(with({})).start_timeout == std::chrono::milliseconds(15000));
    CHECK(parse(with({"--start-timeout-ms", "40000"})).start_timeout == std::chrono::milliseconds(40000));
    // The longest that vehicle_sil_launch gives (a run that waits for a participant started by hand).
    CHECK(parse(with({"--start-timeout-ms", "1000000000000"})).start_timeout == std::chrono::milliseconds(1000000000000));
    for (const std::string_view bad : {"0", "1000000000001", "-1", "5s"})
    {
        CHECK_TEXT(usage_error(with({"--start-timeout-ms", bad})),
                   "--start-timeout-ms must be between 1 and 1000000000000, got: " + std::string(bad));
    }
}

TEST_CASE(options_stats_every_is_how_often_the_statistics_line_comes_while_running)
{
    CHECK(!parse(with({})).statistics_interval.has_value()); // once, at the end
    CHECK(parse(with({"--stats-every-ms", "1000"})).statistics_interval == std::chrono::milliseconds(1000));
    CHECK(parse(with({"--stats-every-ms", "100"})).statistics_interval == std::chrono::milliseconds(100));
    CHECK(parse(with({"--stats-every-ms", "3600000"})).statistics_interval == std::chrono::milliseconds(3600000));
    for (const std::string_view bad : {"99", "3600001", "0", "-1", "1s", "", "18446744073709551616"})
    {
        CHECK_TEXT(usage_error(with({"--stats-every-ms", bad})),
                   "--stats-every-ms must be between 100 and 3600000, got: " + std::string(bad));
    }
    CHECK_TEXT(usage_error(with({"--stats-every-ms"})), "missing value for --stats-every-ms");
    CHECK(bridge_usage().find("--stats-every-ms <ms>") != std::string::npos);
}

TEST_CASE(options_describe_needs_no_registry_and_checks_the_rest_as_a_run_does)
{
    const auto o = parse({"--describe", "--name", "EthBridge", "--network", "ETH1", "--backend", "npcap", "--interface",
                          "Ethernet 2", "--promiscuous", "--all-frames"});
    CHECK(o.describe);
    CHECK(o.registry_uri.empty());
    CHECK_TEXT(o.participant, "EthBridge");
    // vehicle_sil_launch run gives --registry-uri and --start-timeout-ms; check only --name.
    CHECK(parse(with({"--describe", "--start-timeout-ms", "1000"})).describe);
    CHECK_TEXT(usage_error({"--describe", "--backend", "tap", "--interface", "vsil0"}),
               "missing --network: name the SIL Kit Ethernet network to bridge (there is no default, so that the "
               "bridge never joins a network by mistake)");
    CHECK_TEXT(usage_error({"--describe", "--network", "ETH1", "--backend", "packet", "--interface", "eth0"}),
               "--backend packet sends to a real adapter: say what may pass with --ethertype, --src-mac or --all-frames.");
    CHECK_TEXT(usage_error({"--describe", "--list-targets"}),
               "--describe and --list-targets exclude each other: give one of them");
}

TEST_CASE(options_promiscuous_mode_is_auto_unless_one_option_says_otherwise)
{
    using vehicle_sil::eth_link::Promiscuous;
    CHECK(parse(with({"--all-frames"}, "packet")).promiscuous == Promiscuous::Auto);
    CHECK(parse(with({"--all-frames", "--promiscuous"}, "packet")).promiscuous == Promiscuous::On);
    CHECK(parse(with({"--all-frames", "--no-promiscuous"}, "npcap")).promiscuous == Promiscuous::Off);
    CHECK(parse(with({"--all-frames", "--promiscuous", "--promiscuous"}, "pcap")).promiscuous == Promiscuous::On);
    for (const Args& both : {Args{"--promiscuous", "--no-promiscuous"}, Args{"--no-promiscuous", "--promiscuous"}})
    {
        Args args = both;
        args.push_back("--all-frames");
        CHECK_TEXT(usage_error(with(args, "packet")),
                   "--promiscuous and --no-promiscuous contradict each other: give one of them, or neither (the bridge "
                   "then uses promiscuous mode where the interface accepts it)");
    }
    // A TAP device: neither option, and the default does nothing.
    CHECK(parse(with({})).backend == Backend::Tap);
}

TEST_CASE(options_json_is_for_list_targets_only)
{
    const auto list = parse({"--list-targets", "--json"}, Backend::Packet);
    CHECK(list.list_targets);
    CHECK(list.json);
    CHECK(!parse({"--list-targets"}).json);
    const std::string message = "--json is for --list-targets: it writes the list as JSON";
    CHECK_TEXT(usage_error({"--json"}, Backend::Packet), message);
    CHECK_TEXT(usage_error(with({"--json"})), message);
    CHECK_TEXT(usage_error({"--describe", "--network", "ETH1", "--backend", "tap", "--interface", "vsil0", "--json"}), message);
    CHECK(bridge_usage().find("--list-targets [--backend <backend>] [--json]") != std::string::npos);
}

TEST_CASE(options_without_backend_take_the_default_of_the_executable)
{
    // The executable gives its default (bridges/ethernet/app/pcap_library.cpp); any backend can be
    // given here, so the default of Windows is tested on Linux too.
    CHECK(parse({"--list-targets"}, Backend::Npcap).backend == Backend::Npcap);
    CHECK(parse({"--list-targets"}, Backend::Packet).backend == Backend::Packet);
    CHECK(parse({"--list-targets", "--backend", "pcap"}, Backend::Npcap).backend == Backend::Pcap);
    const Args run = {"--registry-uri", "silkit://127.0.0.1:8500", "--network", "ETH1", "--interface", "Ethernet 2",
                      "--ethertype", "0x88b5"};
    CHECK(parse(run, Backend::Npcap).backend == Backend::Npcap);
    CHECK(parse(run, Backend::Packet).backend == Backend::Packet);
    const Args describe = {"--describe", "--network", "ETH1", "--interface", "enp3s0", "--all-frames"};
    CHECK(parse(describe, Backend::Packet).backend == Backend::Packet);
    // The rules of the backend hold for the default as for --backend, and say its name.
    CHECK_TEXT(usage_error({"--registry-uri", "silkit://127.0.0.1:8500", "--network", "ETH1", "--interface", "Ethernet 2"},
                           Backend::Npcap),
               "--backend npcap sends to a real adapter: say what may pass with --ethertype, --src-mac or --all-frames.");
    CHECK_TEXT(usage_error({"--describe", "--network", "ETH1", "--interface", "enp3s0"}, Backend::Packet),
               "--backend packet sends to a real adapter: say what may pass with --ethertype, --src-mac or --all-frames.");
    CHECK_TEXT(usage_error({"--registry-uri", "silkit://127.0.0.1:8500", "--network", "ETH1", "--interface", "vsil0",
                            "--all-frames", "--tap-create"},
                           Backend::Packet),
               "--tap-create needs --backend tap");
    // Where the executable has no default, --backend is still needed.
    CHECK_TEXT(usage_error(run), "missing --backend: choose tap, packet, npcap or pcap");
}
