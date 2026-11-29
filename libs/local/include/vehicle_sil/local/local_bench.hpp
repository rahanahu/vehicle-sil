// SPDX-License-Identifier: MIT
//
// Virtual CAN and LIN buses with ECUs and their J1939 networks and LIN nodes on them, stepped on
// virtual time in the calling thread: running ECUs in this process without SIL Kit
// (vehicle_sil::local).
#pragma once

#include "vehicle_sil/can/host.hpp"
#include "vehicle_sil/can/raw_channel.hpp"
#include "vehicle_sil/can/tap_port.hpp"
#include "vehicle_sil/can/virtual_can_bus.hpp"
#include "vehicle_sil/ecu/ecu.hpp"
#include "vehicle_sil/eth/channel.hpp"
#include "vehicle_sil/eth/virtual_ethernet_bus.hpp"
#include "vehicle_sil/j1939/network.hpp"
#include "vehicle_sil/lin/lin_master.hpp"
#include "vehicle_sil/lin/lin_slave.hpp"
#include "vehicle_sil/lin/virtual_lin_bus.hpp"
#include "vehicle_sil/step/step_driver.hpp"

#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil {

/// Virtual CAN buses (VirtualCanBus), one per network name, and ECUs on them, each ECU on its
/// own host with its own step size, the way separate SIL Kit participants would be. A
/// StepDriver runs them in the calling thread; nothing reads a clock.
///
/// An ECU (add_ecu()) is a vehicle_sil::Ecu: Ecu::j1939(network) attaches an endpoint to the
/// bus named `network`, wraps it in a TapPort and puts a J1939 network on it; the ECUs that name
/// the same network share its bus. Ecu::can(network) (a raw CAN channel) attaches an endpoint of
/// its own to that bus, so an ECU with j1939(network) and can(network) has two endpoints on it,
/// and each receives the other's frames. A bus is made when an ECU first names it (or by a form
/// without a bus name, below), with the constructor's options: VirtualCanBusOptions::inbox_capacity
/// is the bus default for endpoints attached without channel-derived capacities (Ecu::j1939(),
/// injector(), direct bus().attach()), whereas Ecu::can() (consistent with Ecu::ethernet() and
/// Peer::can()) derives its endpoint capacities from RawChannelOptions::port_inbox_capacity and
/// RawChannelOptions::port_event_capacity.
///
/// Forms without a bus name (add_j1939(name, step), inject(time, frame), injector(), bus()) use
/// the only bus. If there is no bus yet, they make it, without a name (the bus "" in the lookups
/// by name until it is named). Only an ECU names a bus: the bus without a name is named by the
/// first Ecu::j1939(network) or Ecu::can(network) that comes, and no second bus is made. So an
/// ECU's network and the forms without a bus name reach the same bus in either order, and with
/// one bus a frame cannot go to a bus no ECU is on. The lookups by a bus name (bus(network),
/// injector(network), inject(network, time, frame)) only look up: a name no bus has is
/// std::out_of_range (the message lists the buses and how to name one), and they make and name
/// no bus.
/// A second bus name makes a second bus, but std::logic_error if an ECU was added without a bus
/// name before (add_j1939(): which bus it is meant to be on would be unclear; the message names
/// those ECUs). With two or more buses, the forms without a bus name throw std::logic_error (the
/// message lists the buses). An add_j1939(), j1939() or can() that throws makes and names no bus.
/// Raw channels need a bus name (Ecu::can("") is std::invalid_argument, like j1939("")).
///
/// LIN: Ecu::lin_master(network) and Ecu::lin_slave(network) attach an endpoint (named like the
/// ECU) to the virtual LIN bus (lin::VirtualLinBus) named `network`, made when an ECU first
/// names it, and make the node on it; the node is initialised then. A LIN bus and a CAN bus
/// cannot have one name (std::invalid_argument in either order). The forms without a bus name
/// are for CAN only. A second master on a LIN bus is std::logic_error (naming both ECUs). A
/// lin_master() or lin_slave() that throws attaches nothing and makes no bus. lin_bus() looks a
/// LIN bus up (add observers there), lin_master() and lin_slave() an ECU's node.
///
/// Look them up by the ECU's name and the network's: network() for the stack, endpoint() for
/// Ethernet: Ecu::ethernet(network) attaches an endpoint to the virtual Ethernet network
/// (eth::VirtualEthernetBus, a hub) named `network`, made when an ECU first names it with the
/// default options, and makes the eth::Channel on it. An Ethernet network cannot have the name
/// of a CAN or LIN bus (std::invalid_argument in either order). ethernet() looks an ECU's
/// channel up, ethernet_bus() the network (attach() an endpoint of a test to it before the first
/// run to send frames to the ECUs or to see theirs).
///
/// fault injection and outages (VirtualCanBus::Endpoint), tap() to listen to its raw frames,
/// host() for the ECU's host. The one-name forms are for an ECU with exactly one network (as
/// add_j1939() makes; also an ECU with one named network). These lookups are for the J1939
/// networks only: a raw channel is not one of them and does not count in the one-name forms;
/// raw_channel() looks it up.
/// inject() sends a raw frame (11 or 29 bit) from an endpoint of its own on a bus, which no
/// network uses (injector()).
///
/// Set up (add_ecu(), add_j1939(), on_step(), and the ECUs' j1939(), can(), lin_master(),
/// lin_slave(), ethernet(), input(), output(), set_agent_options(), on_step(), every(), at() and emplace())
/// before the first run; afterwards they throw std::logic_error. Times: every host starts at 0;
/// run_until(t) runs every step that starts before t. A frame injected with time t reaches a
/// network in its first step after t; t must not be earlier than now(), the end of the last run
/// (the bus refuses the past: std::logic_error).
///
/// One step of an ECU at `now`: its networks, raw channels and Ethernet channels receive and handle what arrived (in
/// the order added), then the writes to its variables whose time has come take effect, then
/// on_step(), every() and at() (in the order added), then its LIN nodes' step(now) (in the order
/// added), then its variables are sampled, then the networks, raw channels and Ethernet channels
/// send. The control
/// agent of an ECU (Ecu::agent()) runs in the calling thread's steps, with no wake-up and no
/// monitoring outputs (those are Peer's). A frame one network
/// of the ECU receives can be sent on to another network (or raw channel) of it in the same
/// step. The LIN buses deliver inside the sender's step (lin::VirtualLinBus).
///
/// Ownership: LocalBench owns the buses, the endpoints, the taps, the networks, the raw channels,
/// the LIN nodes, the hosts and the objects the ECUs emplace(). It destroys the ECUs last added
/// first, each with its host first, then its LIN nodes (the one added last first), then its
/// networks (the one added last first; each network's parts first, then its tap), then its raw
/// channels (the one added last first), then its Ethernet channels (the one added last first),
/// then its control agent, then the objects it emplace()d (the one emplaced last first); then the
/// driver, and last the Ethernet networks, the LIN buses and the CAN buses with the endpoints. References it returns are valid as long as the LocalBench. Observers and tap
/// listeners may outlive it (they are detached). A transport of an ECU's agent
/// (control_silkit::AgentTransport, for an ECU on SIL Kit) must be destroyed before the LocalBench, so the results of the
/// writes still waiting then reach nobody.
///
/// Not thread safe.
class LocalBench
{
public:
    explicit LocalBench(can::VirtualCanBusOptions options = {});
    ~LocalBench();
    LocalBench(const LocalBench&) = delete;
    LocalBench& operator=(const LocalBench&) = delete;

    /// Adds an ECU stepped every `step` (> 0) on a host of its own and returns it.
    /// std::invalid_argument for an empty or a used name, or step <= 0; std::logic_error after
    /// the first run.
    Ecu& add_ecu(std::string name, SimDuration step);
    /// An ECU stepped every `step` with one J1939 network on the only bus (made without a name if
    /// there is none). std::logic_error if there are two or more buses (use add_ecu(name,
    /// step).j1939(network) then), otherwise as add_ecu() and Ecu::j1939(). Nothing is added if
    /// it throws.
    j1939::Network& add_j1939(std::string name, SimDuration step, j1939::NetworkOptions options = {});
    /// The ECU's on_step(): work for the application stage of its host (in the order added,
    /// together with its every() and at()), after its networks handled what they received. Send from
    /// here. std::out_of_range for an unknown name.
    void on_step(std::string_view name, std::function<void(SimTime now)> fn);

    /// The ECU of that name. std::out_of_range for an unknown name.
    [[nodiscard]] Ecu& ecu(std::string_view name) const;
    /// The names of the ECUs, in the order they were added.
    [[nodiscard]] std::vector<std::string> ecu_names() const;
    /// The network `network` of the ECU `ecu`. std::out_of_range for an unknown name.
    [[nodiscard]] j1939::Network& network(std::string_view ecu, std::string_view network) const;
    [[nodiscard]] can::VirtualCanBus::Endpoint& endpoint(std::string_view ecu, std::string_view network) const;
    [[nodiscard]] can::TapPort& tap(std::string_view ecu, std::string_view network) const;
    /// The same for the only network of the ECU `ecu`: std::out_of_range for an unknown ECU,
    /// std::logic_error if it has none or more than one.
    [[nodiscard]] j1939::Network& network(std::string_view ecu) const;
    [[nodiscard]] can::VirtualCanBus::Endpoint& endpoint(std::string_view ecu) const;
    [[nodiscard]] can::TapPort& tap(std::string_view ecu) const;
    /// The ECU's host (std::out_of_range for an unknown name).
    [[nodiscard]] can::Host& host(std::string_view ecu) const;
    /// The raw CAN channel `network` of the ECU `ecu` (Ecu::can(network)). std::out_of_range
    /// for an unknown name.
    [[nodiscard]] can::RawChannel& raw_channel(std::string_view ecu, std::string_view network) const;
    /// The LIN master of the ECU `ecu` on the LIN bus `network` (Ecu::lin_master(network)).
    /// std::out_of_range for an unknown ECU or if it has no LIN master there.
    [[nodiscard]] lin::LinMaster& lin_master(std::string_view ecu, std::string_view network) const;
    /// The LIN slave of the ECU `ecu` on the LIN bus `network` (Ecu::lin_slave(network)).
    /// std::out_of_range for an unknown ECU or if it has no LIN slave there.
    [[nodiscard]] lin::LinSlave& lin_slave(std::string_view ecu, std::string_view network) const;
    /// The Ethernet channel of the ECU `ecu` on the Ethernet network `network`
    /// (Ecu::ethernet(network)). std::out_of_range for an unknown ECU or if it has none there.
    [[nodiscard]] eth::Channel& ethernet(std::string_view ecu, std::string_view network) const;
    /// The Ethernet network `network` (made by an ECU's ethernet()). std::out_of_range for an
    /// unknown name (the message lists the Ethernet networks).
    [[nodiscard]] eth::VirtualEthernetBus& ethernet_bus(std::string_view network) const;
    /// The LIN bus `network` (made by an ECU's lin_master() or lin_slave()). std::out_of_range
    /// for an unknown name (the message lists the LIN buses).
    [[nodiscard]] lin::VirtualLinBus& lin_bus(std::string_view network) const;

    /// Sends `frame` at `time` from the injection endpoint of the only bus (made without a name
    /// if there is none; the result of its send()). std::logic_error if there are two or more
    /// buses (use inject(network, time, frame) then).
    can::SendResult inject(SimTime time, const can::Frame& frame);
    /// The same on the bus `network` (a lookup: it names no bus, see above). std::out_of_range
    /// for an unknown bus.
    can::SendResult inject(std::string_view network, SimTime time, const can::Frame& frame);
    /// The endpoint inject() sends from on the only bus: set a fault injector or an outage on
    /// it like on any other. It receives every frame on the bus; run_until() discards them.
    /// std::logic_error if there are two or more buses (use injector(network) then).
    [[nodiscard]] can::VirtualCanBus::Endpoint& injector();
    /// The same on the bus `network` (a lookup: it names no bus, see above). std::out_of_range
    /// for an unknown bus.
    [[nodiscard]] can::VirtualCanBus::Endpoint& injector(std::string_view network) const;
    /// The only bus (made without a name if there is none). std::logic_error if there are two or
    /// more buses (use bus(network) then).
    [[nodiscard]] can::VirtualCanBus& bus();
    /// The bus `network` (a lookup: it names no bus, see above). std::out_of_range for an
    /// unknown bus.
    [[nodiscard]] can::VirtualCanBus& bus(std::string_view network) const;

    /// Runs every step that starts before `end` and has not run yet. Exceptions of a host
    /// propagate (that host is failed: see host()).
    void run_until(SimTime end);
    /// run_until(now() + duration).
    void run_for(SimDuration duration);
    /// Where the runs got to: the `end` of the last run_until() (0 before).
    [[nodiscard]] SimTime now() const noexcept { return now_; }

private:
    class Site;
    struct Channel;
    struct RawCan;
    struct NamedBus;
    struct NamedLinBus;
    struct NamedEthernetBus;
    struct EthernetChannel;
    [[nodiscard]] Site& site(std::string_view name) const;
    /// The names of the buses, quoted, for messages.
    [[nodiscard]] std::string bus_list() const;
    /// The names of the LIN buses, quoted, for messages ("none" if there is none).
    [[nodiscard]] std::string lin_bus_list() const;
    /// The LIN bus named `network`; nullptr if there is none.
    [[nodiscard]] NamedLinBus* find_lin_bus(std::string_view network) const;
    /// The LIN bus named `network`, made now if there is none.
    lin::VirtualLinBus& use_lin_bus(const std::string& network);
    /// The Ethernet network named `network`; nullptr if there is none.
    [[nodiscard]] NamedEthernetBus* find_ethernet_bus(std::string_view network) const;
    /// The Ethernet network named `network`, made now if there is none.
    eth::VirtualEthernetBus& use_ethernet_bus(const std::string& network);
    /// The kind of the bus named `network` (a CAN bus that has a name, a LIN bus, an Ethernet
    /// network); empty if there is none.
    [[nodiscard]] std::optional<NetworkKind> bus_kind(std::string_view network) const;
    /// std::invalid_argument for the set-up `what` (naming the ECU `ecu`) of a network of the
    /// kind `wanted` if `network` is a bus of another kind.
    void require_name(std::string_view network, std::string_view ecu, std::string_view what, NetworkKind wanted) const;
    /// require_name() for CAN and for LIN.
    void require_can_name(std::string_view network, std::string_view ecu, std::string_view what) const;
    void require_lin_name(std::string_view network, std::string_view ecu, std::string_view what) const;
    /// The bus an ECU's j1939(network) or can(network) uses: the bus of that name, else the bus
    /// without a name, which it is to name; nullptr if there is neither (a new bus).
    [[nodiscard]] NamedBus* bus_to_name(std::string_view network) const;
    /// The bus a form without a bus name (`what`) uses; nullptr if there is none yet.
    /// std::logic_error if there are two or more.
    [[nodiscard]] NamedBus* only_bus_if_any(std::string_view what) const;
    /// std::logic_error (for `what`) if a new bus `network` would be a second bus while an ECU
    /// was added without a bus name.
    void require_new_bus(std::string_view network, std::string_view what) const;
    /// `existing`, or a new bus if it is nullptr, named `network` if that is not empty.
    NamedBus& use_bus(NamedBus* existing, const std::string& network);
    /// The bus of a form without a bus name, made now if there is none (only_bus_if_any()).
    NamedBus& only_bus(std::string_view what);
    /// The bus named `network` for the lookup `call` + `network` + `rest` (as the message writes
    /// it). Names no bus. std::out_of_range if there is none, with the buses and how to name one.
    [[nodiscard]] NamedBus& named_bus(std::string_view network, std::string_view call, std::string_view rest) const;

    can::VirtualCanBusOptions options_;
    /// The buses, in the order made. A bus without a name is always the only one.
    std::vector<std::unique_ptr<NamedBus>> buses_;
    /// The LIN buses, in the order made; destroyed after the ECUs.
    std::vector<std::unique_ptr<NamedLinBus>> lin_buses_;
    /// The Ethernet networks, in the order made; destroyed after the ECUs.
    std::vector<std::unique_ptr<NamedEthernetBus>> ethernet_buses_;
    /// The ECUs added without a bus name (add_j1939()), in the order added.
    std::vector<std::string> unnamed_ecus_;
    std::vector<std::unique_ptr<Site>> sites_;
    step::StepDriver driver_;
    SimTime now_{};
    bool started_ = false;
};

} // namespace vehicle_sil
