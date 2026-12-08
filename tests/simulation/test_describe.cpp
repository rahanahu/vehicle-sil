// SPDX-License-Identifier: MIT
//
// Ecu::describe(): the networks of every use in the order added, the J1939 nodes as they were
// added, the variables of every form in the order declared; the same description on the local
// buses and on SIL Kit, before and after a run and from a step; the declarations stay open; a
// Peer's monitoring outputs are left out; a Peer in real time has no step.
#include "test_harness.hpp"

#include "vehicle_sil/local/local_bench.hpp"
#include "vehicle_sil/peer/peer.hpp"
#include "vehicle_sil/simulation/simulation.hpp"

#include <chrono>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <optional>
#include <stdexcept>
#include <string>
#include <vector>

using namespace std::chrono_literals;
using vehicle_sil::Ecu;
using vehicle_sil::EcuDescription;
using vehicle_sil::NetworkKind;
using vehicle_sil::NetworkUse;
using vehicle_sil::SilKitOptions;
using vehicle_sil::SimTime;
using vehicle_sil::Simulation;
using vehicle_sil::to_json;
namespace control = vehicle_sil::control;
namespace j1939 = vehicle_sil::j1939;
namespace lin = vehicle_sil::lin;

namespace {

const j1939::Name kName = j1939::Name{}.set_identity_number(7).set_manufacturer_code(0x7F0);
const j1939::Name kFlexibleName =
    j1939::Name{}.set_identity_number(8).set_manufacturer_code(0x7F0).set_arbitrary_address_capable(true);

enum class Mode : std::int16_t
{
    Off = -1,
    Idle = 0,
    Run = 2,
};

/// Every use of a network, interleaved with variables of every form.
class Full
{
public:
    explicit Full(Ecu& ecu)
    {
        auto& net = ecu.j1939("J1939_CAN");
        net.add_node({.address = 0x21});
        ecu.input("a.throttle", &throttle_, {.unit = "%", .min = 0.0, .max = 100.0, .step = 0.5, .description = "pedal"});
        net.add_node({.address = 0x22, .name = kName});
        // Claims a free address of 128..247: after a run it has another address than it asked for.
        net.add_node({.address = j1939::kNullAddress, .name = kFlexibleName});
        static_cast<void>(ecu.lin_slave("LIN2", {.subscriptions = {0x10}}));
        ecu.input("b.enabled", &enabled_, {.parameter = true});
        static_cast<void>(ecu.can("J1939_CAN"));
        ecu.input_enum("c.mode", &mode_, {{"off", -1}, {"idle", 0}, {"run", 2}});
        static_cast<void>(ecu.lin_master(
            "LIN1", {{0x10, 2, lin::LinChecksumModel::Enhanced, 10ms, lin::LinPublisher::Master}}));
        ecu.output("d.count", &count_, {.description = "steps"});
        ecu.output_enum("e.state", [this] { return static_cast<int>(count_ % 2); }, {{"even", 0}, {"odd", 1}});
        ecu.input("f.gain", [this] { return gain_; }, [this](double v) { gain_ = v; }, {.min = -1.0});
        static_cast<void>(ecu.can("CAN2"));
        ecu.on_step([this](SimTime) { ++count_; });
    }

private:
    double throttle_ = 0.0;
    bool enabled_ = false;
    Mode mode_ = Mode::Idle;
    std::uint32_t count_ = 0;
    double gain_ = 1.0;
};

/// Throws a Failure that shows both texts.
void check_text(const std::string& actual, const std::string& expected, const std::string& what)
{
    if (actual != expected)
    {
        throw vehicle_sil::unit::Failure(what + ": the descriptions differ.\n--- actual ---\n" + actual +
                                         "--- expected ---\n" + expected);
    }
}

std::optional<SilKitOptions> on(bool silkit)
{
    return silkit ? std::optional<SilKitOptions>(SilKitOptions{}) : std::nullopt;
}

} // namespace

TEST_CASE(describe_lists_networks_nodes_and_variables_in_order)
{
    Simulation sim;
    sim.add<Full>("Full", 5ms);
    const EcuDescription d = sim.ecu("Full").describe();
    CHECK(d.name == "Full");
    CHECK(d.step == std::optional<vehicle_sil::SimDuration>(5ms));

    CHECK_EQ(d.networks.size(), 5u);
    const std::vector<std::pair<std::string, NetworkUse>> expected{{"J1939_CAN", NetworkUse::J1939},
                                                                   {"LIN2", NetworkUse::LinSlave},
                                                                   {"J1939_CAN", NetworkUse::Raw},
                                                                   {"LIN1", NetworkUse::LinMaster},
                                                                   {"CAN2", NetworkUse::Raw}};
    for (std::size_t i = 0; i < expected.size(); ++i)
    {
        CHECK(d.networks[i].name == expected[i].first);
        CHECK(d.networks[i].use == expected[i].second);
    }
    CHECK(d.networks[0].kind() == NetworkKind::Can);
    CHECK(d.networks[1].kind() == NetworkKind::Lin);
    CHECK(d.networks[3].kind() == NetworkKind::Lin);
    CHECK(d.networks[4].kind() == NetworkKind::Can);
    for (std::size_t i = 1; i < d.networks.size(); ++i)
    {
        CHECK(d.networks[i].nodes.empty());
    }

    const auto& nodes = d.networks[0].nodes;
    CHECK_EQ(nodes.size(), 3u);
    CHECK_EQ(nodes[0].address, 0x21);
    CHECK(!nodes[0].name);
    CHECK(!nodes[0].arbitrary_address_capable());
    CHECK_EQ(nodes[1].address, 0x22);
    CHECK(nodes[1].name == std::optional<j1939::Name>(kName));
    CHECK(!nodes[1].arbitrary_address_capable());
    CHECK_EQ(nodes[2].address, j1939::kNullAddress);
    CHECK(nodes[2].name == std::optional<j1939::Name>(kFlexibleName));
    CHECK(nodes[2].arbitrary_address_capable());

    // ecu.connected first (every ECU has it), then the ECU's own in the order declared, then the
    // per-bus connection gates (J1939_CAN deduplicated across j1939() and can(), LIN2, LIN1, CAN2).
    CHECK_EQ(d.variables.size(), 19u);
    CHECK(d.variables[0].name == "ecu.connected" && d.variables[0].type == control::ValueType::Bool &&
          d.variables[0].causality == control::Causality::Input);
    const std::vector<control::VariableInfo> v(d.variables.begin() + 1, d.variables.begin() + 7);
    CHECK(v[0].name == "a.throttle" && v[0].type == control::ValueType::Real && v[0].causality == control::Causality::Input);
    CHECK(v[0].unit == "%" && v[0].min == 0.0 && v[0].max == 100.0 && v[0].step == 0.5 && v[0].description == "pedal");
    CHECK(v[1].name == "b.enabled" && v[1].type == control::ValueType::Bool && v[1].causality == control::Causality::Parameter);
    CHECK(v[2].name == "c.mode" && v[2].type == control::ValueType::Enum && v[2].causality == control::Causality::Input);
    CHECK_EQ(v[2].items.size(), 3u);
    CHECK(v[2].items[0].name == "off" && v[2].items[0].value == -1 && v[2].items[2].name == "run" && v[2].items[2].value == 2);
    CHECK(v[3].name == "d.count" && v[3].type == control::ValueType::Integer && v[3].causality == control::Causality::Output);
    CHECK(v[3].description == "steps");
    CHECK(v[4].name == "e.state" && v[4].type == control::ValueType::Enum && v[4].causality == control::Causality::Output);
    CHECK(v[5].name == "f.gain" && v[5].type == control::ValueType::Real && v[5].causality == control::Causality::Input);
    CHECK(v[5].min == -1.0 && !v[5].max);
    const std::vector<std::string> expected_bus_vars{
        "ecu.bus.J1939_CAN.connected", "ecu.bus.J1939_CAN.tx", "ecu.bus.J1939_CAN.rx",
        "ecu.bus.LIN2.connected",      "ecu.bus.LIN2.tx",      "ecu.bus.LIN2.rx",
        "ecu.bus.LIN1.connected",      "ecu.bus.LIN1.tx",      "ecu.bus.LIN1.rx",
        "ecu.bus.CAN2.connected",      "ecu.bus.CAN2.tx",      "ecu.bus.CAN2.rx",
    };
    for (std::size_t i = 0; i < expected_bus_vars.size(); ++i)
    {
        const auto& info = d.variables[7 + i];
        CHECK(info.name == expected_bus_vars[i]);
        CHECK(info.type == control::ValueType::Bool);
        CHECK(info.causality == control::Causality::Input);
        CHECK(info.initial == control::Value{true});
        CHECK(vehicle_sil::is_builtin_variable(info.name));
    }
}

TEST_CASE(describe_is_the_same_on_local_and_silkit_before_and_after_a_run)
{
    std::optional<std::string> reference;
    for (const bool silkit : {false, true})
    {
        const std::string where = silkit ? "SIL Kit" : "local";
        Simulation sim(on(silkit));
        sim.add<Full>("Full", 5ms);
        Ecu& ecu = sim.ecu("Full");
        const std::string before = to_json(ecu.describe());
        if (!reference)
        {
            reference = before;
        }
        check_text(before, *reference, where + ", before the run");
        sim.run_for(600ms);
        check_text(to_json(ecu.describe()), *reference, where + ", after the run");
        // What the description leaves out did change: the flexible node claimed an address, and a
        // Peer's agent got its monitoring outputs.
        const j1939::Network& net = silkit ? sim.peer("Full").network("J1939_CAN") : sim.local().network("Full", "J1939_CAN");
        CHECK(net.node(2).address() != j1939::kNullAddress);
        CHECK_EQ(net.node(2).requested_address(), j1939::kNullAddress);
        CHECK(silkit ? ecu.agent().schema().size() > 19u : ecu.agent().schema().size() == 19u);
    }
}

TEST_CASE(describe_works_from_a_step)
{
    Simulation sim;
    auto& full = sim.add<Full>("Full", 5ms);
    static_cast<void>(full);
    Ecu& ecu = sim.ecu("Full");
    std::vector<std::string> seen;
    ecu.at(SimTime{} + 10ms, [&](SimTime) { seen.push_back(to_json(ecu.describe())); });
    const std::string before = to_json(ecu.describe());
    sim.run_for(20ms);
    CHECK_EQ(seen.size(), 1u);
    check_text(seen.at(0), before, "from a step");
}

/// A variable that cannot be read yet, one that a step changes, and an enum.
class Initials
{
public:
    explicit Initials(Ecu& ecu)
    {
        ecu.output("g.broken", [this]() -> double {
            if (!ready_)
            {
                throw std::runtime_error("not ready");
            }
            return 1.0;
        });
        ecu.output("h.counter", &counter_);
        ecu.output_enum("i.state", [] { return 2; }, {{"two", 2}});
        ecu.on_step([this](SimTime) {
            ready_ = true;
            counter_ += 7;
        });
    }

private:
    bool ready_ = false;
    std::int32_t counter_ = 5;
};

TEST_CASE(describe_gives_the_initial_values_of_the_variables)
{
    // Full: a real, a bool, an enum and an integer, each as it was declared.
    {
        Simulation sim;
        sim.add<Full>("Full", 5ms);
        const EcuDescription d = sim.ecu("Full").describe();
        CHECK(d.variables[0].initial == control::Value{true}); // ecu.connected
        CHECK(d.variables[1].initial == control::Value{0.0});
        CHECK(d.variables[2].initial == control::Value{false});
        CHECK(d.variables[3].initial == control::Value{std::int64_t{0}}); // an enum: its value
        CHECK(d.variables[4].initial == control::Value{std::int64_t{0}});
        CHECK(to_json(d).find("\"initial\": 0,") != std::string::npos);
    }
    // A getter that throws gives null; the first description keeps its values for the later ones.
    {
        Simulation sim;
        sim.add<Initials>("Initials", 5ms);
        Ecu& ecu = sim.ecu("Initials");
        const EcuDescription before = ecu.describe();
        CHECK(!before.variables[1].initial);
        CHECK(before.variables[2].initial == control::Value{std::int64_t{5}});
        CHECK(before.variables[3].initial == control::Value{std::int64_t{2}});
        CHECK(to_json(before).find("\"initial\": null,") != std::string::npos);
        sim.run_for(20ms);
        check_text(to_json(ecu.describe()), to_json(before), "after the run");
    }
    // No description before the first step: the values are unknown, not what the steps made of them.
    {
        Simulation sim;
        sim.add<Full>("Full", 5ms);
        sim.run_for(20ms);
        for (const auto& variable : sim.ecu("Full").describe().variables)
        {
            CHECK(!variable.initial);
        }
    }
}

TEST_CASE(describe_leaves_the_declarations_open)
{
    for (const bool silkit : {false, true})
    {
        Simulation sim(on(silkit));
        Ecu& ecu = sim.add_ecu("Open", 10ms);
        static_cast<void>(ecu.j1939("CAN").add_node({.address = 0x30}));
        double a = 0.0;
        double b = 0.0;
        ecu.input("a", &a);
        CHECK_EQ(ecu.describe().variables.size(), 5u); // ecu.connected, a, and CAN's 3 bus gates
        // Still open: one more variable, network and node after describe().
        ecu.output("b", &b);
        static_cast<void>(ecu.can("RAW"));
        static_cast<void>(ecu.j1939("CAN2").add_node({.address = 0x31}));
        const EcuDescription d = ecu.describe();
        CHECK_EQ(d.variables.size(), 12u); // ecu.connected, a, b, and 3*3 bus gates
        CHECK(d.variables[2].name == "b");
        CHECK(d.variables[2].initial == control::Value{0.0});
        CHECK_EQ(d.networks.size(), 3u);
        CHECK(d.networks[2].name == "CAN2");
        std::optional<control::Value> during_step;
        ecu.on_step([&](SimTime) {
            b = 42.0;
            if (!during_step)
            {
                during_step = ecu.describe().variables[2].initial;
            }
        });
        sim.run_for(30ms);
        CHECK(during_step == control::Value{0.0});
        const EcuDescription after = ecu.describe();
        CHECK_EQ(after.variables.size(), 12u);
        CHECK(after.variables[2].initial == control::Value{0.0});
    }
}

TEST_CASE(describe_an_ecu_without_variables)
{
    Simulation sim;
    Ecu& plain = sim.add_ecu("Plain", 1ms);
    static_cast<void>(plain.can("CAN"));
    // Built-in variables only (ecu.connected + CAN's 3 bus gates), before its agent is made and after.
    const auto can_builtins = [](const EcuDescription& d) {
        return d.variables.size() == 4 && d.variables[0].name == "ecu.connected" &&
               d.variables[1].name == "ecu.bus.CAN.connected" && d.variables[2].name == "ecu.bus.CAN.tx" &&
               d.variables[3].name == "ecu.bus.CAN.rx";
    };
    CHECK(can_builtins(plain.describe()));
    const std::string before = to_json(plain.describe());
    static_cast<void>(plain.agent());
    CHECK(can_builtins(plain.describe()));
    CHECK(to_json(plain.describe()) == before);
    Ecu& empty = sim.add_ecu("Empty", 2ms);
    const EcuDescription d = empty.describe();
    CHECK(d.name == "Empty" && d.networks.empty() && d.variables.size() == 1 && d.variables[0].name == "ecu.connected");
    CHECK(d.step == std::optional<vehicle_sil::SimDuration>(2ms));
}

TEST_CASE(describe_a_real_time_peer_has_no_step)
{
    Simulation sim(SilKitOptions{}); // a registry of this process
    vehicle_sil::PeerOptions options;
    options.participant = "Bridge";
    options.registry_uri = sim.registry_uri();
    options.virtual_time = std::nullopt;
    vehicle_sil::Peer peer(options);
    static_cast<void>(peer.j1939("CAN").add_node({.address = 0x40}));
    const EcuDescription d = peer.describe();
    CHECK(d.name == "Bridge");
    CHECK(!d.step);
    CHECK_EQ(d.networks.size(), 1u);
    CHECK(d.networks[0].use == NetworkUse::J1939);
}

namespace {

/// One network of every use and two variables, for the fixed text below.
class Pinned
{
public:
    explicit Pinned(Ecu& ecu)
    {
        ecu.j1939("CAN1").add_node({.address = 0x22, .name = kName});
        static_cast<void>(ecu.ethernet("ETH", {.mac = vehicle_sil::eth::MacAddress{{0x02, 0x00, 0x00, 0x00, 0x00, 0x05}}}));
        ecu.input("a.gain", &gain_, {.unit = "%", .min = 0.0});
        static_cast<void>(ecu.lin_slave("LIN2", {.subscriptions = {0x10}}));
        static_cast<void>(ecu.can("CAN2"));
        static_cast<void>(ecu.lin_master(
            "LIN1", {{0x10, 2, lin::LinChecksumModel::Enhanced, 10ms, lin::LinPublisher::Master}}));
        ecu.output("b.count", &count_);
    }

private:
    double gain_ = 1.0;
    std::uint32_t count_ = 0;
};

/// to_json(description) with the version of vehicle-sil replaced by "<version>".
std::string pinned_json(const EcuDescription& description)
{
    std::string text = to_json(description);
    const std::string version = std::string("\"vehicle_sil\": \"") + vehicle_sil::version() + "\"";
    const std::size_t at = text.find(version);
    if (at != std::string::npos)
    {
        text.replace(at, version.size(), "\"vehicle_sil\": \"<version>\"");
    }
    return text;
}

} // namespace

TEST_CASE(describe_gives_the_same_text_on_local_and_silkit)
{
    // The whole text, so that a change to how either implementation assembles its description
    // shows here.
    const std::string expected = R"({
  "vehicle_sil_ecu": 1,
  "vehicle_sil": "<version>",
  "name": "Pinned",
  "step_ns": 5000000,
  "networks": [
    {
      "name": "CAN1",
      "kind": "can",
      "use": "j1939",
      "nodes": [
        {
          "address": 34,
          "j1939_name": "0x00000000FE000007",
          "arbitrary_address_capable": false
        }
      ],
      "mac": null,
      "controller": "CAN1"
    },
    {
      "name": "ETH",
      "kind": "ethernet",
      "use": "ethernet",
      "nodes": [],
      "mac": "02:00:00:00:00:05",
      "controller": "ETH"
    },
    {
      "name": "LIN2",
      "kind": "lin",
      "use": "lin_slave",
      "nodes": [],
      "mac": null,
      "controller": "LIN2"
    },
    {
      "name": "CAN2",
      "kind": "can",
      "use": "raw",
      "nodes": [],
      "mac": null,
      "controller": "CAN2.raw"
    },
    {
      "name": "LIN1",
      "kind": "lin",
      "use": "lin_master",
      "nodes": [],
      "mac": null,
      "controller": "LIN1",
      "min_slot_ns": 10000000
    }
  ],
  "variables": [
    {
      "name": "ecu.connected",
      "type": "bool",
      "causality": "input",
      "unit": "",
      "min": null,
      "max": null,
      "step": null,
      "description": "on its buses; false: off all of them (CAN, LIN and Ethernet), its steps go on",
      "initial": true,
      "items": [],
      "builtin": true
    },
    {
      "name": "a.gain",
      "type": "real",
      "causality": "input",
      "unit": "%",
      "min": 0,
      "max": null,
      "step": null,
      "description": "",
      "initial": 1,
      "items": [],
      "builtin": false
    },
    {
      "name": "b.count",
      "type": "integer",
      "causality": "output",
      "unit": "",
      "min": null,
      "max": null,
      "step": null,
      "description": "",
      "initial": 0,
      "items": [],
      "builtin": false
    },
    {
      "name": "ecu.bus.CAN1.connected",
      "type": "bool",
      "causality": "input",
      "unit": "",
      "min": null,
      "max": null,
      "step": null,
      "description": "connected to bus CAN1; false: blocks TX and RX on this bus",
      "initial": true,
      "items": [],
      "builtin": true
    },
    {
      "name": "ecu.bus.CAN1.tx",
      "type": "bool",
      "causality": "input",
      "unit": "",
      "min": null,
      "max": null,
      "step": null,
      "description": "transmit gate on bus CAN1; false: blocks TX on this bus",
      "initial": true,
      "items": [],
      "builtin": true
    },
    {
      "name": "ecu.bus.CAN1.rx",
      "type": "bool",
      "causality": "input",
      "unit": "",
      "min": null,
      "max": null,
      "step": null,
      "description": "receive gate on bus CAN1; false: blocks RX on this bus",
      "initial": true,
      "items": [],
      "builtin": true
    },
    {
      "name": "ecu.bus.ETH.connected",
      "type": "bool",
      "causality": "input",
      "unit": "",
      "min": null,
      "max": null,
      "step": null,
      "description": "connected to bus ETH; false: blocks TX and RX on this bus",
      "initial": true,
      "items": [],
      "builtin": true
    },
    {
      "name": "ecu.bus.ETH.tx",
      "type": "bool",
      "causality": "input",
      "unit": "",
      "min": null,
      "max": null,
      "step": null,
      "description": "transmit gate on bus ETH; false: blocks TX on this bus",
      "initial": true,
      "items": [],
      "builtin": true
    },
    {
      "name": "ecu.bus.ETH.rx",
      "type": "bool",
      "causality": "input",
      "unit": "",
      "min": null,
      "max": null,
      "step": null,
      "description": "receive gate on bus ETH; false: blocks RX on this bus",
      "initial": true,
      "items": [],
      "builtin": true
    },
    {
      "name": "ecu.bus.LIN2.connected",
      "type": "bool",
      "causality": "input",
      "unit": "",
      "min": null,
      "max": null,
      "step": null,
      "description": "connected to bus LIN2; false: blocks TX and RX on this bus",
      "initial": true,
      "items": [],
      "builtin": true
    },
    {
      "name": "ecu.bus.LIN2.tx",
      "type": "bool",
      "causality": "input",
      "unit": "",
      "min": null,
      "max": null,
      "step": null,
      "description": "transmit gate on bus LIN2; false: blocks TX on this bus",
      "initial": true,
      "items": [],
      "builtin": true
    },
    {
      "name": "ecu.bus.LIN2.rx",
      "type": "bool",
      "causality": "input",
      "unit": "",
      "min": null,
      "max": null,
      "step": null,
      "description": "receive gate on bus LIN2; false: blocks RX on this bus",
      "initial": true,
      "items": [],
      "builtin": true
    },
    {
      "name": "ecu.bus.CAN2.connected",
      "type": "bool",
      "causality": "input",
      "unit": "",
      "min": null,
      "max": null,
      "step": null,
      "description": "connected to bus CAN2; false: blocks TX and RX on this bus",
      "initial": true,
      "items": [],
      "builtin": true
    },
    {
      "name": "ecu.bus.CAN2.tx",
      "type": "bool",
      "causality": "input",
      "unit": "",
      "min": null,
      "max": null,
      "step": null,
      "description": "transmit gate on bus CAN2; false: blocks TX on this bus",
      "initial": true,
      "items": [],
      "builtin": true
    },
    {
      "name": "ecu.bus.CAN2.rx",
      "type": "bool",
      "causality": "input",
      "unit": "",
      "min": null,
      "max": null,
      "step": null,
      "description": "receive gate on bus CAN2; false: blocks RX on this bus",
      "initial": true,
      "items": [],
      "builtin": true
    },
    {
      "name": "ecu.bus.LIN1.connected",
      "type": "bool",
      "causality": "input",
      "unit": "",
      "min": null,
      "max": null,
      "step": null,
      "description": "connected to bus LIN1; false: blocks TX and RX on this bus",
      "initial": true,
      "items": [],
      "builtin": true
    },
    {
      "name": "ecu.bus.LIN1.tx",
      "type": "bool",
      "causality": "input",
      "unit": "",
      "min": null,
      "max": null,
      "step": null,
      "description": "transmit gate on bus LIN1; false: blocks TX on this bus",
      "initial": true,
      "items": [],
      "builtin": true
    },
    {
      "name": "ecu.bus.LIN1.rx",
      "type": "bool",
      "causality": "input",
      "unit": "",
      "min": null,
      "max": null,
      "step": null,
      "description": "receive gate on bus LIN1; false: blocks RX on this bus",
      "initial": true,
      "items": [],
      "builtin": true
    }
  ],
  "control": null,
  "features": []
}
)";
    for (const bool silkit : {false, true})
    {
        Simulation sim(on(silkit));
        sim.add<Pinned>("Pinned", 5ms);
        check_text(pinned_json(sim.ecu("Pinned").describe()), expected, silkit ? "SIL Kit" : "local");
    }
}

TEST_CASE(describe_gives_the_text_of_a_real_time_peer)
{
    Simulation sim(SilKitOptions{}); // a registry of this process
    vehicle_sil::PeerOptions options;
    options.participant = "Bridge";
    options.registry_uri = sim.registry_uri();
    options.virtual_time = std::nullopt;
    vehicle_sil::Peer peer(options);
    static_cast<void>(peer.can("CAN"));
    const std::string expected = R"({
  "vehicle_sil_ecu": 1,
  "vehicle_sil": "<version>",
  "name": "Bridge",
  "step_ns": null,
  "networks": [
    {
      "name": "CAN",
      "kind": "can",
      "use": "raw",
      "nodes": [],
      "mac": null,
      "controller": "CAN.raw"
    }
  ],
  "variables": [
    {
      "name": "ecu.connected",
      "type": "bool",
      "causality": "input",
      "unit": "",
      "min": null,
      "max": null,
      "step": null,
      "description": "on its buses; false: off all of them (CAN, LIN and Ethernet), its steps go on",
      "initial": true,
      "items": [],
      "builtin": true
    },
    {
      "name": "ecu.bus.CAN.connected",
      "type": "bool",
      "causality": "input",
      "unit": "",
      "min": null,
      "max": null,
      "step": null,
      "description": "connected to bus CAN; false: blocks TX and RX on this bus",
      "initial": true,
      "items": [],
      "builtin": true
    },
    {
      "name": "ecu.bus.CAN.tx",
      "type": "bool",
      "causality": "input",
      "unit": "",
      "min": null,
      "max": null,
      "step": null,
      "description": "transmit gate on bus CAN; false: blocks TX on this bus",
      "initial": true,
      "items": [],
      "builtin": true
    },
    {
      "name": "ecu.bus.CAN.rx",
      "type": "bool",
      "causality": "input",
      "unit": "",
      "min": null,
      "max": null,
      "step": null,
      "description": "receive gate on bus CAN; false: blocks RX on this bus",
      "initial": true,
      "items": [],
      "builtin": true
    }
  ],
  "control": null,
  "features": []
}
)";
    check_text(pinned_json(peer.describe()), expected, "real-time Peer");
}

TEST_CASE(describe_reserved_variable_names_are_refused_alike)
{
    // "peer." is reserved for a Peer's monitoring outputs on both implementations, at the
    // declaration, and "ecu." for the variables every ECU has; the message names the ECU, the
    // variable and the rule. Nothing is declared.
    for (const bool silkit : {false, true})
    {
        Simulation sim(on(silkit));
        Ecu& ecu = sim.add_ecu("Named", 10ms);
        int x = 0;
        for (const auto& declare : std::vector<std::function<void()>>{
                 [&] { ecu.input("peer.steps", &x); },
                 [&] { ecu.output("peer.mine", &x); },
                 [&] { ecu.output("peer.", [] { return 1; }); },
                 [&] { ecu.input_enum("peer.mode", &x, {{"a", 0}}); },
                 [&] { ecu.output_enum("peer.state", [] { return 0; }, {{"a", 0}}); },
                 [&] { ecu.input("peer.get", [] { return 1.0; }, [](double) {}); }})
        {
            CHECK(vehicle_sil::unit::throws_if<std::invalid_argument>(declare, [](const std::invalid_argument& e) {
                const std::string what = e.what();
                return what.find("\"Named\"") != std::string::npos && what.find("starts with \"peer.\"") != std::string::npos &&
                       what.find("reserved for the monitoring outputs of a Peer") != std::string::npos;
            }));
        }
        for (const auto& declare : std::vector<std::function<void()>>{[&] { ecu.input("ecu.connected", &x); },
                                                                       [&] { ecu.output("ecu.mine", &x); }})
        {
            CHECK(vehicle_sil::unit::throws_if<std::invalid_argument>(declare, [](const std::invalid_argument& e) {
                const std::string what = e.what();
                return what.find("\"Named\"") != std::string::npos && what.find("starts with \"ecu.\"") != std::string::npos &&
                       what.find("reserved for the variables vehicle-sil gives every ECU") != std::string::npos;
            }));
        }
        CHECK_EQ(ecu.describe().variables.size(), 1u); // ecu.connected
        // Other names that only look alike are the ECU's.
        ecu.output("peers.count", &x);
        ecu.output("app.peer.x", &x);
        ecu.output("peer", &x);
        ecu.output("ecu", &x);
        CHECK_EQ(ecu.describe().variables.size(), 5u);
    }
}

TEST_CASE(describe_bus_monitoring_prefixes_are_refused_alike)
{
    // "j1939." (a Peer's monitoring outputs of its J1939 networks) and "can.", "lin.", "eth."
    // (kept for the monitoring of the other buses) are refused at the declaration on both
    // implementations; the message names the ECU, the variable, the prefix and the way out.
    for (const bool silkit : {false, true})
    {
        Simulation sim(on(silkit));
        Ecu& ecu = sim.add_ecu("Named", 10ms);
        static_cast<void>(ecu.j1939("VehicleCAN"));
        int x = 0;
        for (const std::string prefix : {"j1939.", "can.", "lin.", "eth."})
        {
            for (const auto& declare : std::vector<std::function<void()>>{
                     [&] { ecu.input(prefix + "speed", &x); },
                     [&] { ecu.output(prefix + "VehicleCAN.frames_sent", &x); },
                     [&] { ecu.output(prefix, [] { return 1; }); },
                     [&] { ecu.input_enum(prefix + "mode", &x, {{"a", 0}}); },
                     [&] { ecu.output_enum(prefix + "state", [] { return 0; }, {{"a", 0}}); },
                     [&] { ecu.input(prefix + "get", [] { return 1.0; }, [](double) {}); }})
            {
                CHECK(vehicle_sil::unit::throws_if<std::invalid_argument>(declare, [&](const std::invalid_argument& e) {
                    const std::string what = e.what();
                    return what.find("\"Named\"") != std::string::npos &&
                           what.find("\" starts with \"" + prefix + "\", which is reserved for the monitoring outputs of ") !=
                               std::string::npos &&
                           what.find(": choose a name that does not start with it") != std::string::npos;
                }));
            }
        }
        CHECK(vehicle_sil::unit::throws_with<std::invalid_argument>(
            [&] { ecu.output("j1939.engine_speed", &x); },
            "the variable name \"j1939.engine_speed\" starts with \"j1939.\", which is reserved for the monitoring "
            "outputs of a Peer's J1939 networks (\"j1939.<network>.frames_sent\" and the like; PeerOptions::monitor): "
            "choose a name that does not start with it"));
        CHECK_EQ(ecu.describe().variables.size(), 4u); // ecu.connected + VehicleCAN's 3 bus gates
        // Names that contain a prefix later, or only look alike, are the ECU's; "spy." is not reserved.
        for (const char* name : {"my.j1939.x", "engine.can.speed", "j1939", "can", "canbus.x", "linear.x", "ethernet.x",
                                 "J1939.x", "spy.missed", "spy.mine"})
        {
            ecu.output(name, &x);
        }
        CHECK_EQ(ecu.describe().variables.size(), 14u);
    }
}

TEST_CASE(describe_reports_controller_and_lin_min_slot_identically_on_local_and_silkit)
{
    std::optional<std::string> reference;
    for (const bool silkit : {false, true})
    {
        Simulation sim(on(silkit));
        Ecu& ecu = sim.add_ecu("Multi", 5ms);
        static_cast<void>(ecu.j1939("J_DEF"));
        static_cast<void>(ecu.can("RAW_BUS"));
        static_cast<void>(ecu.lin_master(
            "LIN_M",
            {{0x10, 2, lin::LinChecksumModel::Enhanced, 20ms, lin::LinPublisher::Master},
             {0x11, 2, lin::LinChecksumModel::Enhanced, 10ms, lin::LinPublisher::Slave},
             {0x12, 4, lin::LinChecksumModel::Enhanced, 15ms, lin::LinPublisher::Master}}));
        static_cast<void>(ecu.lin_slave("LIN_S", {.subscriptions = {0x10}}));
        static_cast<void>(ecu.ethernet("ETH_BUS"));

        const EcuDescription d = ecu.describe();
        CHECK_EQ(d.networks.size(), 5u);
        CHECK(d.networks[0].controller == std::optional<std::string>("J_DEF"));
        CHECK(!d.networks[0].min_slot.has_value());
        CHECK(d.networks[1].controller == std::optional<std::string>("RAW_BUS.raw"));
        CHECK(d.networks[2].controller == std::optional<std::string>("LIN_M"));
        CHECK(d.networks[2].min_slot == std::optional<vehicle_sil::SimDuration>(10ms));
        CHECK(d.networks[3].controller == std::optional<std::string>("LIN_S"));
        CHECK(!d.networks[3].min_slot.has_value());
        CHECK(d.networks[4].controller == std::optional<std::string>("ETH_BUS"));
        CHECK(!d.networks[4].min_slot.has_value());

        const std::string json = to_json(d);
        CHECK(json.find("\"controller\": \"RAW_BUS.raw\"") != std::string::npos);
        CHECK(json.find("\"min_slot_ns\": 10000000") != std::string::npos);
        if (!reference)
        {
            reference = json;
        }
        check_text(json, *reference, silkit ? "SIL Kit" : "local");
    }

    // Custom J1939ChannelOptions::controller_name on a SIL Kit Peer is reported in controller.
    {
        Simulation sim(SilKitOptions{});
        vehicle_sil::PeerOptions options;
        options.participant = "CustomCtrlPeer";
        options.registry_uri = sim.registry_uri();
        options.virtual_time = vehicle_sil::VirtualTimeOptions{5ms};
        vehicle_sil::Peer peer(options);
        static_cast<void>(peer.j1939("J_CUSTOM", vehicle_sil::J1939ChannelOptions{.controller_name = "CustomCanCtrl"}));
        const EcuDescription d = peer.describe();
        CHECK_EQ(d.networks.size(), 1u);
        CHECK(d.networks[0].controller == std::optional<std::string>("CustomCanCtrl"));
        CHECK(to_json(d).find("\"controller\": \"CustomCanCtrl\"") != std::string::npos);
    }
}
