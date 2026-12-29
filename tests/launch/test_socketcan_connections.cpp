// SPDX-License-Identifier: MIT
#include "test_harness.hpp"

#include "vehicle_sil/launch/connections.hpp"
#include "vehicle_sil/socketcan/can_interfaces.hpp"

#include <string>
#include <vector>

using namespace vehicle_sil;
using namespace vehicle_sil::launch;
using namespace vehicle_sil::socketcan;

namespace {

ConnectionsReport requested(const CanInterfaceInfo& info, const std::string& target)
{
    ConnectionsReport report;
    report.file = "simulation.yaml";
    report.readable = true;
    report.per_network = {{"DIAG_CAN", NetworkKind::Can, "vehicle_sil_socketcan_bridge", {},
                           read_target_list(interfaces_json({info})), {}, "socketcan"}};
    const std::vector<config::ConnectRequest> requests{{"DIAG_CAN", target}};
    report.request = ConnectionsRequest{{}, check_requested(report.per_network, requests)};
    return report;
}

} // namespace

TEST_CASE(connections_socketcan_down_is_selectable_but_needs_setup_before_run)
{
    CanInterfaceInfo info;
    info.name = "vcan1";
    info.kind = "vcan";
    const auto down = requested(info, "vcan1");
    CHECK(down.exit_code() == 0);
    const auto text = format_connections_text(down);
    CHECK(text.find("requested: --connect DIAG_CAN=vcan1  usable") != std::string::npos);
    CHECK(text.find("note: interface vcan1 is down") != std::string::npos);
    CHECK(text.find("sudo ip link set vcan1 up") != std::string::npos);
    const auto json = format_connections_json(down);
    CHECK(json.find("\"up\": false") != std::string::npos);
    CHECK(json.find("sudo ip link set vcan1 up") != std::string::npos);

    info.up = true;
    const auto up = requested(info, "socketcan:vcan1");
    CHECK(up.exit_code() == 0);
    CHECK(format_connections_text(up).find("sudo ip") == std::string::npos);
    CHECK(format_connections_json(up).find("sudo ip") == std::string::npos);
}

TEST_CASE(connections_socketcan_setup_note_quotes_the_device_and_accounts_for_unset_bitrate)
{
    CanInterfaceInfo info;
    info.name = "test$'bus";
    const auto list = read_target_list(interfaces_json({info}));
    CHECK(list.notes.size() == 1);
    CHECK(list.notes[0].find(R"(sudo ip link set 'test$'\''bus' type can bitrate <bit/s> && sudo ip link set 'test$'\''bus' up)") !=
          std::string::npos);
}

TEST_CASE(connections_socketcan_explains_ethernet_prefixes_only_on_a_missing_interface)
{
    CanInterfaceInfo info;
    info.name = "vcan0";
    info.kind = "vcan";
    info.up = true;
    for (const std::string name : {"npcap:vcan0", "packet:vcan0", "tap:vcan0"})
    {
        const auto missing = requested(info, name);
        CHECK(missing.exit_code() == 1);
        CHECK(missing.request->connect.at(0).code == "target-not-listed");
        CHECK(missing.request->connect.at(0).target == name);
        CHECK(format_connections_text(missing).find("Ethernet backend") != std::string::npos);
        CHECK(format_connections_json(missing).find("socketcan:<interface>") != std::string::npos);
        const auto message = missing_interface_message(name, {info});
        CHECK(message.find("Ethernet backend") != std::string::npos);
        CHECK(message.find("socketcan:vcan0") != std::string::npos);
    }
    for (const std::string name : {"vcan9", "eth0:1", "TAP:x", "pcap:x", "npcap"})
    {
        CHECK(format_connections_text(requested(info, name)).find("Ethernet backend") == std::string::npos);
        CHECK(missing_interface_message(name, {}).find("Ethernet backend") == std::string::npos);
    }
    info.name = "npcap:vcan0";
    const auto listed = requested(info, info.name);
    CHECK(listed.exit_code() == 0);
    CHECK(format_connections_text(listed).find("Ethernet backend") == std::string::npos);
}
