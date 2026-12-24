// SPDX-License-Identifier: MIT
//
// One SIL Kit participant with its J1939 networks and LIN nodes, assembled and run
// (vehicle_sil::Peer).
#pragma once

#include "vehicle_sil/can/host.hpp"
#include "vehicle_sil/can/raw_channel.hpp"
#include "vehicle_sil/can/tap_port.hpp"
#include "vehicle_sil/can_silkit/silkit_can_port.hpp"
#include "vehicle_sil/core/participant_runtime.hpp"
#include "vehicle_sil/core/simulation_controller.hpp"
#include "vehicle_sil/ecu/ecu.hpp"
#include "vehicle_sil/ecu/j1939_node_argument.hpp"
#include "vehicle_sil/j1939/network.hpp"
#include "vehicle_sil/step/real_time_clock.hpp"

#include <atomic>
#include <chrono>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil {

namespace step {
class RealTimeDriver;
} // namespace step

class Peer;

namespace detail {

struct PeerMonitor;
struct PeerMonitorSources;

PeerMonitorSources peer_monitor_sources(Peer& peer);

/// For vehicle_sil::Simulation only, which makes its peers before it knows the end of the run:
/// with virtual time, the peer runs no step that starts at or after `end` (the earlier of this
/// and VirtualTimeOptions::end applies). Unlike VirtualTimeOptions::end, those steps still take
/// part in the time synchronisation, but do nothing, so what the peer did does not depend on
/// when a controller's stop reaches it. Autonomous: the peer stops itself after its last step
/// before `end`. Only before start() and with virtual time (std::logic_error); `end` must be
/// after 0 (std::invalid_argument).
void set_virtual_time_end(Peer& peer, SimTime end);

/// For vehicle_sil::Simulation only, which checks the network names across the peers of its
/// process: before the peer makes a CAN, LIN or Ethernet network, it calls `check` with the
/// network's name in the simulation (PeerOptions::network_names; without an entry, the name the
/// code gives), its kind and the call (e.g. `lin_slave("LIN1")`, with the simulation's name after
/// it if that is another); `check` refuses it by throwing. Only before start() (std::logic_error).
void set_network_check(Peer& peer,
                       std::function<void(const std::string& network, NetworkKind kind, const std::string& call)> check);

/// What start() of `peer` would throw for the entries of PeerOptions::j1939_nodes that no node took
/// (std::invalid_argument); nothing for a started peer. start_together() calls it for every peer
/// before it starts any.
void require_j1939_nodes_taken(const Peer& peer);

/// The kind of the network that the code of `peer` names `network`, if it has one.
[[nodiscard]] std::optional<NetworkKind> network_kind(const Peer& peer, std::string_view network);

/// The kind of the network of `peer` whose name in the simulation is `network`
/// (PeerOptions::network_names), if it has one.
[[nodiscard]] std::optional<NetworkKind> simulation_network_kind(const Peer& peer, std::string_view network);

/// The name in the simulation of the network that the code of `peer` names `network`
/// (PeerOptions::network_names); `network` itself without an entry for it.
[[nodiscard]] const std::string& simulation_network_name(const Peer& peer, const std::string& network);

} // namespace detail

/// An entry of PeerOptions::j1939_nodes that no node took, with what is needed to say why and what
/// to write instead.
struct UnusedJ1939Node
{
    enum class Reason : std::uint8_t
    {
        NoNetwork,    ///< the ECU has no J1939 network with that name in the simulation
        NoNodes,      ///< that network of the ECU has no node
        NoNodeAtFrom, ///< no node of the ECU on that network has the address `from` in its code
        /// The node that the entry is for (the one at `from` in the code; without `from`, the
        /// network's node) was added after the network's first step (j1939::Network::
        /// close_node_overrides()), so it keeps the values in its code. Only a caller that steps
        /// the peer itself before start() (host()) gets there.
        AddedAfterFirstStep,
    };
    /// A J1939 network of the ECU: its name in the simulation and the name its code gives it (the
    /// same without an entry of PeerOptions::network_names).
    struct Network
    {
        std::string simulation;
        std::string code;
    };

    ecu_executable::J1939NodeOverride entry;
    Reason reason = Reason::NoNetwork;
    /// The addresses that the code gives the ECU's nodes on that network (j1939::Node::
    /// coded_address()), in the order they were added; empty for NoNetwork and NoNodes.
    std::vector<j1939::Address> coded_addresses{};
    /// The J1939 networks of the ECU, in the order they were added.
    std::vector<Network> networks{};
};

struct PeerOptions
{
    std::string participant;
    std::string registry_uri = "silkit://localhost:8500";
    /// As ParticipantRuntimeOptions::participant_configuration.
    std::string participant_configuration = "{}";
    /// Coordinated: a SimulationController (another participant) starts and stops the
    /// simulation. Autonomous: the peer runs on its own until stop() or request_stop(), or with
    /// virtual time until virtual_time.end (it stops itself after its last step before the end).
    LifecycleMode lifecycle = LifecycleMode::Autonomous;
    /// Set: SIL Kit's time synchronisation steps the peer with this step (J1939 and LIN); an
    /// `end` must be after 0 (std::invalid_argument).
    /// Empty: real time; a RealTimeDriver steps the peer on its own thread (J1939 only; SIL Kit
    /// CAN ports in real-time mode, or external ports such as Vector XL).
    std::optional<VirtualTimeOptions> virtual_time = VirtualTimeOptions{};
    std::chrono::milliseconds shutdown_timeout{5000};
    /// As ParticipantRuntimeOptions::name_in_use_wait.
    std::chrono::milliseconds name_in_use_wait{5000};
    /// Real time: the longest time between two steps (RealTimeDriverOptions::max_idle).
    SimDuration max_idle = std::chrono::milliseconds(10);
    /// Real time: the clock of the driver and the ports. nullptr: the peer uses a
    /// SteadyRealTimeClock of its own. Must outlive the peer.
    step::RealTimeClock* real_time_clock = nullptr;
    /// Other names for the networks, where the simulation calls a network differently from this
    /// ECU's code: the simulation's name -> the name the code gives (j1939(), can(), lin_master(),
    /// lin_slave(), ethernet()). {{"VehicleCAN", "J1939_CAN"}}: what the code makes with
    /// j1939("J1939_CAN") is on the SIL Kit network "VehicleCAN". Only the SIL Kit network and the
    /// names of the monitoring outputs below change: the code still says "J1939_CAN" everywhere
    /// (network(), describe(), the controller's name). A network without an entry keeps its name;
    /// an entry whose two names are the same changes nothing; an entry for a network the ECU does
    /// not have is not looked at (the same options may serve several ECUs). An ECU executable
    /// takes these as --map-network (ecu_main()).
    /// std::invalid_argument from the constructor for an empty name, for one name of the code
    /// under two names of the simulation, and, with an entry that changes a name, for a
    /// participant_configuration that gives a controller a Network (SIL Kit would use that one;
    /// any participant_configuration in a build that cannot read it, i.e. without rapidyaml);
    /// from the call that makes a network if two networks of the ECU would be one in the
    /// simulation, and from j1939(name, port) for a name with an entry (nothing to rename).
    std::map<std::string, std::string> network_names{};
    /// Other values for J1939 nodes of this ECU than its code gives (the address, and the
    /// identity number, function instance and ECU instance of the NAME), for the same ECU code
    /// run more than once on one network. An entry names the network as the simulation does
    /// (`network`: the name after network_names, not the code's name where the two differ) and
    /// the node by the address its code gives it (`node.from`; without it, the only node of the
    /// ECU on that network). The node is added with the new values, as if its code had given
    /// them (j1939::NetworkOptions::node_overrides, also for a network on a port of the caller's);
    /// describe() and the monitoring outputs then say the new values. Other ECUs that have this
    /// node's address or whole NAME in their code are not changed by it. An ECU executable takes
    /// these as --j1939-node (ecu_main()).
    /// Only the nodes added before start() take an entry: a node added later keeps the values in
    /// its code. An entry that changes nothing is not looked at.
    /// std::invalid_argument from the constructor for an empty network name, a value out of its
    /// range, two entries for one network with the same `from`, and an entry without `from`
    /// beside another one for its network; from add_node() as j1939::NetworkOptions::node_overrides
    /// says (an entry that cannot be applied to its node, a second node an entry would be for);
    /// from start() for entries that no node took (unused_j1939_nodes()).
    std::vector<ecu_executable::J1939NodeOverride> j1939_nodes{};
    /// With a control agent (Ecu::input(), output(), agent()): it also gets the peer's monitoring
    /// outputs, after the ECU's variables, when its schema is completed (control::Agent::
    /// complete_schema(): by a transport such as control_silkit::AgentTransport, the first submit()
    /// or start(), whichever comes first), for the J1939 networks and nodes that exist then
    /// (j1939() is std::logic_error afterwards; nodes added afterwards are not monitored).
    /// Read at the agent's samples, on the step thread:
    ///   peer.steps, peer.speed (simulation seconds per wall-clock second since the previous
    ///   sample: 0 at the first one, and low after the simulation stood still),
    ///   peer.app_time_max_us (the longest application-and-LIN stage since then, without the
    ///   J1939 handling and the writes applied before it);
    ///   for each J1939 network N (its name in the simulation, see network_names): j1939.N.bus_state (-1 unknown, 0 error active, 1 error
    ///   passive, 2 bus off) and the counters j1939.N.frames_received, frames_sent,
    ///   send_failures, send_queue_full, receive_overflows, held_dropped, address_violations,
    ///   transport_aborts_sent, transport_aborts_received, transport_timeouts,
    ///   transport_rejected, transport_bam_dropped, transport_bam_replaced (NetworkStatistics);
    ///   for each node i of N: j1939.N.node<i>.address and j1939.N.node<i>.address_state
    ///   (0 fixed, 1 not started, 2 claiming, 3 claimed, 4 cannot claim);
    /// and events "j1939.N.node<i>: <state> at address <a>" (the state named as in the items)
    /// when a node's address state or address changes (Warning for cannot_claim). The ECU cannot
    /// declare a variable that starts with "peer." or "j1939." (Ecu::input() and the like refuse
    /// it, also with monitor = false); one registered directly on agent() with one of these names
    /// is std::invalid_argument when the schema is completed. A
    /// failed step is not reported here (no later step runs to report it): read failed() and
    /// error() instead. Without an agent, nothing is monitored.
    bool monitor = true;
    /// As ParticipantRuntimeOptions::wait_for_controller_ready (only with LifecycleMode::Autonomous
    /// and virtual_time set). Empty (default): disabled.
    std::optional<std::string> wait_for_controller_ready{};
};

struct J1939ChannelOptions
{
    j1939::NetworkOptions network{};
    /// The SIL Kit CAN port. real_time_clock is set by the peer.
    can::SilKitCanPortOptions port{};
    /// Name of the SIL Kit CAN controller. Empty: the network name.
    std::string controller_name;
};

/// One SIL Kit participant and what runs in it: J1939 networks on CAN, LIN masters and slaves,
/// channels of raw Ethernet frames, and the application's work for each step. The peer creates the participant, the
/// controllers and the ports, steps everything (with SIL Kit's time synchronisation, or in real
/// time with a RealTimeDriver), initialises the LIN nodes when communication is ready, and tears
/// it all down in the right order. It is an Ecu: an application written against Ecu& runs on a
/// peer as it does on the local buses (Ecu::j1939(network) is j1939(network) with default port
/// options). Ecu::lin_master() and Ecu::lin_slave() make a SIL Kit LIN controller named like
/// the network, a lin::SilKitLinPort on it and the node (virtual time only). Ecu::ethernet()
/// makes a SIL Kit Ethernet controller named like the network, an eth::SilKitEthPort on it and
/// the eth::Channel (virtual time only); the controller is activated when communication is
/// ready.
///
///     vehicle_sil::Peer peer({.participant = "Engine", .registry_uri = uri});
///     auto& ecu = peer.j1939("J1939_CAN1").add_node({.address = 0x00, .name = name});
///     peer.every(100ms, [&](SimTime) { static_cast<void>(ecu.send(pgn, model.encode())); });
///     peer.start();
///     peer.wait();
///
/// One step at `now`, in this order (as Ecu states): the J1939 networks, the raw CAN channels
/// (Ecu::can()) and the Ethernet channels (Ecu::ethernet()) receive and handle what arrived (in
/// the order they were added), then the application (on_step(), every() and at(), in the order
/// added), then the LIN nodes' step(now) (in the order added), then the J1939 networks, raw
/// channels and Ethernet channels send (in the same order). The
/// ECU's control agent (Ecu::agent()) applies the writes right before the application and
/// samples right after the LIN stage (before the monitoring of PeerOptions::monitor reads the
/// networks). In real time, a write queued on the agent wakes the driver (Host::post(), with at
/// most one wake-up pending), so it takes effect in the next step instead of after up to
/// max_idle; when the peer stops, the agent stops waking it. LIN requests made by the
/// application (LinMaster::set_frame_data(), LinSlave::set_response()) take effect in the same
/// step; what the LIN nodes receive
/// is reported in their step, and the application sees it in the next one. The LIN nodes are
/// initialised (init()) when communication is ready, before the first step.
///
/// Names: a network name is one kind of network (J1939 and raw CAN may share a CAN network; a
/// LIN network's name and an Ethernet network's name are their own), and no two SIL Kit controllers of the peer have one name
/// (std::invalid_argument).
///
/// Set up (j1939(), can(), lin_master(), lin_slave(), ethernet(), input(), output(),
/// set_agent_options(), on_step(), every(), at(), emplace(), and the networks' nodes, handlers,
/// parts, observers and tap listeners, the LIN nodes' and Ethernet channels' handlers) before
/// start(); the set-up functions throw
/// std::logic_error afterwards. Nodes may still be added from a step, as Network::add_node()
/// allows. With monitoring (PeerOptions::monitor), j1939() also throws std::logic_error once the
/// agent's schema is complete.
///
/// Ownership: the peer owns the participant, the controllers, the ports, the networks, the
/// LIN nodes, the control agent and the objects made by emplace(); references it returns are
/// valid as long as the peer. What the handlers refer to (models) must outlive the networks:
/// emplace() it, or declare it before the peer. stop() (and the destructor) stops the steps
/// (real time: the driver, then the lifecycle; virtual time: the lifecycle), closes the SIL Kit
/// ports and cancels the writes still waiting on the agent (control::Agent::finish()); the
/// destructor then destroys the LIN nodes (each before its port), the networks (their parts
/// first), the taps and the ports (an external port closes in its destructor), the raw CAN
/// channels and their ports, the Ethernet channels and their ports, the host, the participant, the control agent, and last the
/// emplace()d objects (the one emplaced last first). So the emplace()d objects go after the
/// participant: their destructors must not use SIL Kit services (the participant, controllers
/// or Pub/Sub made through runtime()); make an object that does so after the peer instead, so
/// that it goes first. A transport of the agent (control_silkit::AgentTransport) is made after
/// the peer and destroyed before it (not emplace()d); stop the peer first, so that the transport
/// still sends the cancelled writes as its last word.
///
/// Threading: set up, start() and wait() from one thread. The steps run on SIL Kit's thread
/// (virtual time) or on the driver's thread (real time); handlers, the application, observers
/// and tap listeners run there, so read what they record after wait() or stop(). stop() from
/// any thread but a step or a SIL Kit handler (use request_stop() there), and from another
/// thread only after start() returned; concurrent stop() calls are serialised. Destroy the peer
/// only after a stop() of another thread has returned. failed() and error() from any thread,
/// also from a step.
class Peer : public Ecu
{
public:
    /// Connects to the registry (SilKit::SilKitError on failure).
    explicit Peer(PeerOptions options);
    ~Peer() override;
    Peer(const Peer&) = delete;
    Peer& operator=(const Peer&) = delete;

    /// A J1939 network on a SIL Kit CAN controller of network `network_name`. Its port is
    /// wrapped in a TapPort (tap()). std::invalid_argument for an empty name, a name used
    /// before (also a LIN network's), or a controller name (J1939ChannelOptions::controller_name,
    /// else the network name) that a controller of this peer has, also a raw channel's
    /// "<network>.raw", a LIN controller's and an Ethernet controller's.
    j1939::Network& j1939(std::string network_name, J1939ChannelOptions options = {});
    /// A J1939 network on a port the caller made (e.g. a Vector XL ExternalPortAdapter with
    /// real_time_clock()), owned by the peer from now on and destroyed before the participant.
    /// The port's time domain must match the peer's (real time: TimeDomain::RealTime);
    /// std::logic_error otherwise. std::invalid_argument for a name used before (also a LIN
    /// network's).
    j1939::Network& j1939(std::string name, std::unique_ptr<can::Port> port, j1939::NetworkOptions options = {});
    /// Ecu::describe(): the participant name, the virtual time step (empty in real time), the
    /// networks in the order added (also those of j1939(name, port)) and the ECU's variables.
    [[nodiscard]] EcuDescription describe() const override;
    /// Runs `fn` in every step (see the class comment for the order).
    void on_step(std::function<void(SimTime now)> fn) override;
    /// With virtual time: runs `fn` in the peer's first received step `t0`, then in the first step
    /// at or after `t0 + period`, `t0 + 2 * period`, ... (once per step at most; a step that passes
    /// several boundaries runs it once and preserves the phase; `fn` receives the absolute step
    /// time `now`). In real time: runs `fn` in the first step at or after 0, period, 2 * period,
    /// ... (vehicle_sil::periodic()). std::invalid_argument for period <= 0 or an empty function.
    void every(SimDuration period, std::function<void(SimTime now)> fn) override;
    /// Runs `fn` once, in the first step at or after `time` (vehicle_sil::once_at()).
    /// std::invalid_argument for an empty function.
    void at(SimTime time, std::function<void(SimTime now)> fn) override;

    /// std::out_of_range for an unknown name.
    [[nodiscard]] j1939::Network& network(std::string_view name) const;
    /// The names of the J1939 networks, in the order they were added.
    [[nodiscard]] std::vector<std::string> network_names() const;
    /// The entries of PeerOptions::j1939_nodes that change something and that no node took so far
    /// (after start(): none, since start() refuses them), in their order. For whoever set the ECU
    /// up and wants to say what is wrong before start() throws (ecu_main()).
    [[nodiscard]] std::vector<UnusedJ1939Node> unused_j1939_nodes() const;
    [[nodiscard]] can::TapPort& tap(std::string_view name) const;
    /// The SIL Kit port of a network made by j1939(network_name); nullptr for an external port.
    [[nodiscard]] can::SilKitCanPort* silkit_port(std::string_view name) const;
    /// The raw CAN channel on the network `name` (Ecu::can(name)). std::out_of_range for an
    /// unknown name.
    [[nodiscard]] can::RawChannel& raw_channel(std::string_view name) const;

    /// The participant. The peer starts its CAN controllers and initialises its LIN nodes in a
    /// CommunicationReady handler that it adds (ParticipantRuntime::add_communication_ready_handler()),
    /// so a handler set or added here runs after the peer's and does not replace it. A controller
    /// that fails there fails the participant (ParticipantRuntime::report_failure(), with the
    /// network's name).
    [[nodiscard]] ParticipantRuntime& runtime() noexcept { return *runtime_; }
    /// The ECU's control agent if it has one (it declared a variable, agent() was called, or the
    /// peer started), else nullptr; unlike Ecu::agent(), it makes none. For whoever attaches a transport to the
    /// agents that exist (ecu_main()).
    [[nodiscard]] control::Agent* find_agent() noexcept { return agent_.find(); }
    [[nodiscard]] can::Host& host() noexcept { return host_; }
    [[nodiscard]] bool uses_virtual_time() const noexcept { return options_.virtual_time.has_value(); }
    /// Real time: the clock of the driver and the ports (for external ports). nullptr with
    /// virtual time.
    [[nodiscard]] step::RealTimeClock* real_time_clock() const noexcept { return clock_; }

    /// Makes the control agent if there is none yet (every ECU has its input ecu.connected) and
    /// completes its schema (with the monitoring outputs: std::invalid_argument for a clash, and
    /// the peer stays unstarted), starts the lifecycle and waits until the participant runs
    /// (ParticipantRuntime::start()), then, in real time, starts the driver. Once only
    /// (std::logic_error). First of all, std::invalid_argument for entries of
    /// PeerOptions::j1939_nodes that no node took (the peer stays unstarted); from then on a node
    /// that is added keeps the values in its code (j1939::Network::close_node_overrides()).
    void start(std::chrono::milliseconds timeout = std::chrono::seconds(30));
    /// Waits until the lifecycle ends (ParticipantRuntime::wait_until_finished()). Real time:
    /// then stops the driver.
    std::optional<SilKit::Services::Orchestration::ParticipantState> wait(std::chrono::milliseconds timeout = std::chrono::minutes(10));
    /// start(), then wait().
    std::optional<SilKit::Services::Orchestration::ParticipantState> run(std::chrono::milliseconds timeout = std::chrono::minutes(10));
    /// Stops the steps (real time: the driver first) and the lifecycle, waits for it, closes
    /// the SIL Kit ports and cancels the writes still waiting on the control agent
    /// (control::Agent::finish()). Idempotent; never throws. The networks and the agent stay for
    /// reading.
    void stop(std::string_view reason = "stopped") noexcept;
    /// Asks the lifecycle to stop without waiting (also from a step). After a failure
    /// (failed()) the stop is given only once the lifecycle is in Error
    /// (ParticipantRuntime::request_stop()).
    void request_stop(std::string_view reason = "stop requested") noexcept;

    /// A step failed: the host (a network, the application, a LIN node, a port), the step
    /// handler or the real-time driver threw. In both time modes the lifecycle then goes to
    /// Error (ParticipantRuntime::report_failure() for the driver), and wait() returns.
    [[nodiscard]] bool failed() const;
    /// Why (empty if not failed).
    [[nodiscard]] std::string error() const;

private:
    friend void detail::set_virtual_time_end(Peer& peer, SimTime end);
    friend void detail::set_network_check(
        Peer& peer, std::function<void(const std::string& network, NetworkKind kind, const std::string& call)> check);
    friend void detail::require_j1939_nodes_taken(const Peer& peer);
    friend std::optional<NetworkKind> detail::network_kind(const Peer& peer, std::string_view network);
    friend std::optional<NetworkKind> detail::simulation_network_kind(const Peer& peer, std::string_view network);
    friend const std::string& detail::simulation_network_name(const Peer& peer, const std::string& network);
    friend detail::PeerMonitorSources detail::peer_monitor_sources(Peer& peer);

    struct Channel;
    struct RawCan;
    struct LinNode;
    struct Ethernet;
    j1939::Network& add_j1939(const std::string& network, j1939::NetworkOptions options) override;
    /// Ecu::can(): a raw channel on a SIL Kit CAN controller of its own, named "<network>.raw"
    /// (std::invalid_argument if a controller of this peer has that name).
    can::RawChannel& add_can(const std::string& network, can::RawChannelOptions options) override;
    /// Ecu::lin_master() and Ecu::lin_slave(): a SIL Kit LIN controller named `network`, its
    /// lin::SilKitLinPort and the node (virtual time only; std::logic_error in real time).
    lin::LinMaster& add_lin_master(const std::string& network, lin::LinScheduleTable schedule,
                                   lin::LinMasterOptions options) override;
    lin::LinSlave& add_lin_slave(const std::string& network, lin::LinSlaveOptions options) override;
    /// Ecu::ethernet(): a SIL Kit Ethernet controller named `network`, its eth::SilKitEthPort and
    /// the channel (virtual time only; std::logic_error in real time). The options are checked
    /// before the controller is made (it cannot be removed again).
    eth::Channel& add_ethernet(const std::string& network, eth::ChannelOptions options) override;
    /// Checks the name of a new Ethernet network `network`: std::invalid_argument for a name or
    /// a controller name in use, and what the network check (detail::set_network_check()) refuses.
    void require_ethernet_name(const std::string& network) const;
    /// Checks the name of a new LIN network `network` for the call `what` (lin_master() or
    /// lin_slave()): std::invalid_argument for a name or a controller name in use, and what the
    /// network check (detail::set_network_check()) refuses.
    void require_lin_name(const std::string& network, const char* what) const;
    /// std::logic_error (naming `network`) once the monitoring outputs are registered: a network
    /// added afterwards would not be monitored.
    void require_unmonitored(const std::string& network, const char* call = "j1939") const;
    /// Adds a LIN node on the LIN network `network` (checked by require_lin_name()), with its SIL
    /// Kit controller and port. Check the node's arguments first: the controller cannot be
    /// removed again. The caller makes the master or slave on the port and removes the node if
    /// that throws.
    LinNode& add_lin_node(const std::string& network, lin::LinRole role);
    /// Checks the name of a new CAN network `network` for the call `what` (j1939 or can):
    /// std::invalid_argument if it is the name of a network of another kind of this peer, and
    /// what the network check (detail::set_network_check()) refuses.
    void require_can_name(const std::string& network, const char* what) const;
    void keep(std::shared_ptr<void> object) override;
    void require_not_started(const char* what) const override;
    [[nodiscard]] bool started() const noexcept override { return started_; }
    detail::EcuAgent& ecu_agent() noexcept override { return agent_; }
    /// Binds a new control agent to this peer (detail::EcuAgent): the wakeup in real time, and
    /// the monitoring outputs when the schema is completed.
    void bind_agent(control::Agent& agent);
    /// detail::set_virtual_time_end().
    void set_end(SimTime end);
    /// true if a SIL Kit CAN controller of this peer (a J1939 network's or a raw channel's) has
    /// the name `controller`. A LIN controller is named like its LIN network (lin_), an Ethernet
    /// controller like its Ethernet network (ethernet_).
    [[nodiscard]] bool controller_is_used(const std::string& controller) const;
    void require_virtual_time(const char* what) const;
    /// The one place that turns the name the code gives a network into its name in the simulation
    /// (PeerOptions::network_names): `network` itself without an entry for it. Every SIL Kit
    /// controller is made on simulation_name(<the code's name>), and the monitoring outputs are
    /// named with it (the test peer.controllers_are_made_on_the_simulation_name reads the sources).
    [[nodiscard]] const std::string& simulation_name(const std::string& network) const;
    /// `"<network>"`, and ` ("<name>" in the simulation)` after it if that is another name.
    [[nodiscard]] std::string network_text(const std::string& network) const;
    /// `call`, and ` (the network "<name>" of the simulation)` after it if the network that the
    /// code names `network` has another name there.
    [[nodiscard]] std::string call_text(const std::string& call, const std::string& network) const;
    /// std::invalid_argument for the call `call` that makes the network `network` if a network of
    /// this peer that the code names differently has the same name in the simulation: whatever
    /// their kinds and whichever was made first, the two would be one bus (and one name of the
    /// monitoring outputs).
    void require_own_simulation_name(const std::string& network, const std::string& call) const;
    /// std::invalid_argument for the entries of PeerOptions::j1939_nodes that no node took.
    void require_j1939_nodes_taken() const;
    Channel& add_channel(std::string name);
    /// For both j1939(): the entries of PeerOptions::j1939_nodes for the network that the code
    /// names `network` (their `network` is its name in the simulation) as `options.node_overrides`,
    /// and their indices in PeerOptions::j1939_nodes in the same order.
    [[nodiscard]] std::vector<std::size_t> give_j1939_nodes(const std::string& network, j1939::NetworkOptions& options) const;
    [[nodiscard]] Channel& channel(std::string_view name) const;
    void run_application(SimTime now);

    /// First: the emplace()d objects go after everything else.
    detail::OwnedObjects owned_;
    /// Second: the control agent goes after the networks and before the emplace()d objects.
    detail::EcuAgent agent_;
    PeerOptions options_;
    /// The end of the handled steps (VirtualTimeOptions::end or set_end()); virtual time only.
    std::optional<SimTime> end_;
    std::unique_ptr<ParticipantRuntime> runtime_;
    std::unique_ptr<step::RealTimeClock> own_clock_;
    step::RealTimeClock* clock_ = nullptr;
    can::Host host_;
    std::vector<std::unique_ptr<Channel>> channels_;
    /// The raw CAN channels (Ecu::can()); not in channels_, so network() and the other lookups
    /// by name are J1939 only (raw_channel() looks here).
    std::vector<std::unique_ptr<RawCan>> raw_channels_;
    /// The LIN nodes, in the order added.
    std::vector<std::unique_ptr<LinNode>> lin_;
    /// The Ethernet channels (Ecu::ethernet()), in the order added.
    std::vector<std::unique_ptr<Ethernet>> ethernet_;
    /// PeerOptions::network_names the other way round (the code's name -> the simulation's),
    /// without the entries whose two names are the same.
    std::map<std::string, std::string> simulation_names_;
    /// detail::set_network_check(); empty: none.
    std::function<void(const std::string& network, NetworkKind kind, const std::string& call)> network_check_;
    std::vector<std::function<void(SimTime)>> step_functions_;
    /// Numbers the networks, raw channels, LIN nodes and Ethernet channels in the order added
    /// (describe()).
    std::size_t added_ = 0;
    /// PeerOptions::monitor: set when the agent's schema is completed (before the first step).
    std::shared_ptr<detail::PeerMonitor> monitor_;
    std::mutex mutex_; ///< serialises stop(); guards driver_ and stopping_ against start()
    std::unique_ptr<step::RealTimeDriver> driver_;
    /// driver_ once it runs (set once in start()), for failed(), error() and wait() without the
    /// lock: a step may call them while stop() holds the lock and waits for the step.
    std::atomic<step::RealTimeDriver*> running_driver_{nullptr};
    bool stopping_ = false;
    bool started_ = false;
};

/// Starts `peers` and the controller together, each peer from its own thread (as separate
/// processes would), and waits until every start has returned. Use it for Coordinated peers in
/// one process. Rethrows the controller's exception, else the first of a peer's start(); joins
/// every thread first.
void start_together(SimulationController& controller, const std::vector<Peer*>& peers,
                    std::chrono::milliseconds timeout = std::chrono::seconds(30));
/// The same without a controller: a controller elsewhere (another process or thread) starts
/// the simulation. Rethrows the first exception of a peer's start(); joins every thread first.
void start_together(const std::vector<Peer*>& peers, std::chrono::milliseconds timeout = std::chrono::seconds(30));

} // namespace vehicle_sil
