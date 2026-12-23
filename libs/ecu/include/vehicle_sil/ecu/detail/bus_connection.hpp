// SPDX-License-Identifier: MIT
//
// The connection of one ECU to its buses (the input "ecu.connected" every ECU has) and the ports
// that cut it (vehicle_sil::ecu, no SIL Kit). For the Ecu implementations (Peer, LocalBench).
#pragma once

#include "vehicle_sil/can/port.hpp"
#include "vehicle_sil/control/agent.hpp"
#include "vehicle_sil/core/sim_time.hpp"
#include "vehicle_sil/eth/port.hpp"
#include "vehicle_sil/j1939/network.hpp"
#include "vehicle_sil/lin/lin_port.hpp"

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace vehicle_sil::detail {

/// The input every ECU has: true while the ECU is on its buses.
inline constexpr std::string_view kConnectedVariable = "ecu.connected";
/// The prefix of the per-bus connection gate inputs: "ecu.bus.<net>.{connected,tx,rx}".
inline constexpr std::string_view kBusVariablePrefix = "ecu.bus.";

[[nodiscard]] inline std::string bus_connected_variable(std::string_view network)
{
    std::string out(kBusVariablePrefix);
    out += network;
    out += ".connected";
    return out;
}

[[nodiscard]] inline std::string bus_tx_variable(std::string_view network)
{
    std::string out(kBusVariablePrefix);
    out += network;
    out += ".tx";
    return out;
}

[[nodiscard]] inline std::string bus_rx_variable(std::string_view network)
{
    std::string out(kBusVariablePrefix);
    out += network;
    out += ".rx";
    return out;
}

/// Per-bus directional gate state for one network of an ECU (ecu.bus.<net>.{connected,tx,rx}).
/// Written on the step thread before bus receive (Agent::on_pre_step()); read by the gated ports
/// (also from LIN callbacks on another thread).
struct BusGate
{
    std::string name;
    std::atomic<bool> connected{true};
    std::atomic<bool> tx{true};
    std::atomic<bool> rx{true};

    explicit BusGate(std::string bus_name) : name(std::move(bus_name)) {}
};

/// Whether one ECU is on its buses (all of them: CAN, LIN and Ethernet), plus optional per-bus
/// directional gates (ecu.bus.<net>.{connected,tx,rx}). The ECU's step writes them (kConnectedVariable
/// in Agent::on_step_begin(); per-bus gates in Agent::on_pre_step()); the ports of the ECU read
/// them (GatedCanPort, GatedLinPort, GatedEthPort).
///
/// - Effective TX: ecu.connected() && bus.connected && bus.tx.
/// - Effective RX: ecu.connected_for(time) && bus.connected && bus.rx.
/// - For kConnectedVariable: a bus event stamped `t` reaches the ECU only if it was connected
///   after the last change made in a step before `t` (TX [T1, T2), RX (T1, T2]).
/// - For per-bus gates: applied before bus receive (Agent::on_pre_step()), so both TX and RX are
///   gated on the symmetric half-open interval [T1, T2), and reconnecting does not trigger on_reconnect().
///
/// Thread safe (the LIN ports report on their own thread).
class BusConnection
{
public:
    BusConnection() = default;
    BusConnection(const BusConnection&) = delete;
    BusConnection& operator=(const BusConnection&) = delete;

    /// Called by the ECU before the writes of the step at `now` (the time a change is made at).
    void begin_step(SimTime now);
    /// true while connected globally (ecu.connected, for what is sent now).
    [[nodiscard]] bool connected() const;
    /// For an event stamped `time` (ecu.connected; see the class comment).
    [[nodiscard]] bool connected_for(SimTime time) const;
    /// Registers a named bus and returns its gate handle (idempotent; nullptr for an empty name).
    /// If `added` is non-null, sets `*added` to true when a new bus entry was created.
    [[nodiscard]] const BusGate* register_bus(std::string_view network, bool* added = nullptr);
    /// The names of the registered buses, in registration order.
    [[nodiscard]] std::vector<std::string> bus_names() const;
    /// Current per-bus gate states (true if the network is not registered).
    [[nodiscard]] bool bus_connected(std::string_view network) const;
    [[nodiscard]] bool bus_tx(std::string_view network) const;
    [[nodiscard]] bool bus_rx(std::string_view network) const;
    /// Direct per-bus gate setters (primarily for unit tests; no-op if not registered).
    void set_bus_connected(std::string_view network, bool value);
    void set_bus_tx(std::string_view network, bool value);
    void set_bus_rx(std::string_view network, bool value);
    /// Effective TX gate: connected() && (bus == nullptr || (bus->connected && bus->tx)).
    [[nodiscard]] bool can_tx(const BusGate* bus) const;
    /// Per-bus RX gate only: bus == nullptr || (bus->connected && bus->rx).
    [[nodiscard]] static bool bus_can_rx(const BusGate* bus) noexcept;
    /// Effective RX gate: connected_for(time) && bus_can_rx(bus).
    [[nodiscard]] bool can_rx(const BusGate* bus, SimTime time) const;
    /// What the ECU does when it comes back (its J1939 networks: announce_again()). Called once
    /// in the step it comes back in, if it was off before that step (not for a write of false and
    /// then true in one step). Only triggered by kConnectedVariable, not per-bus gates. Set before the run.
    void set_on_reconnect(std::function<void()> fn) { on_reconnect_ = std::move(fn); }
    /// Registers kConnectedVariable on `agent` (a bool input, true at the start). Its setter
    /// calls set().
    void declare(control::Agent& agent);
    /// Registers ecu.bus.<net>.{connected,tx,rx} as pre-step bool inputs on `agent` for every
    /// registered bus, in registration order.
    void declare_buses(control::Agent& agent);
    /// The write of the input (initial state before the first begin_step(), or in the current step).
    void set(bool connected);

private:
    [[nodiscard]] BusGate* find_bus_locked(std::string_view network) const noexcept;

    mutable std::mutex mutex_;
    bool current_ = true;
    bool previous_ = true; ///< before the step changed_at_
    std::optional<SimTime> changed_at_;
    std::optional<SimTime> reconnected_at_; ///< the step on_reconnect_ last ran in
    std::optional<SimTime> now_;            ///< unset until the first begin_step()
    std::function<void()> on_reconnect_;
    std::vector<std::unique_ptr<BusGate>> buses_;
};

/// A CAN port of an ECU that keeps the ECU off the bus while it is not connected: send() returns
/// SendResult::Failed (nothing goes to `inner`; the stacks count it as a failed send and drop the
/// frame), and the frames received while not connected are taken from `inner` and dropped. The
/// port's events (about the ECU's own controller) pass. Use it like `inner`; `inner` and
/// `connection` must outlive it.
class GatedCanPort final : public can::Port
{
public:
    GatedCanPort(can::Port& inner, const BusConnection& connection, const BusGate* bus = nullptr) noexcept :
      inner_(inner), connection_(connection), bus_(bus)
    {
    }

    void set_bus(const BusGate* bus) noexcept { bus_ = bus; }

    [[nodiscard]] can::TimeDomain time_domain() const noexcept override { return inner_.time_domain(); }
    [[nodiscard]] can::TransmitCapabilities transmit_capabilities() const noexcept override
    {
        return inner_.transmit_capabilities();
    }
    std::size_t release_before(SimTime now, can::FrameSink sink) override;
    can::SendResult send(const can::TimedFrame& frame) override;
    can::SendResult send(const can::TimedFrame& frame, std::uint64_t token) override;
    std::size_t release_events_before(SimTime now, can::PortEventSink sink) override
    {
        return inner_.release_events_before(now, sink);
    }
    void set_wakeup(can::Wakeup wakeup) override { inner_.set_wakeup(std::move(wakeup)); }

private:
    can::Port& inner_;
    const BusConnection& connection_;
    const BusGate* bus_ = nullptr;
};

/// An Ethernet port of an ECU that keeps the ECU off the network while it is not connected, like
/// GatedCanPort: send() returns SendResult::Failed (nothing goes to `inner`; the channel counts
/// the frame as dropped), and the frames received while not connected are taken from `inner` and
/// dropped. The port's events pass. `inner` and `connection` must outlive it.
class GatedEthPort final : public eth::Port
{
public:
    GatedEthPort(eth::Port& inner, const BusConnection& connection, const BusGate* bus = nullptr) noexcept :
      inner_(inner), connection_(connection), bus_(bus)
    {
    }

    void set_bus(const BusGate* bus) noexcept { bus_ = bus; }

    [[nodiscard]] eth::TimeDomain time_domain() const noexcept override { return inner_.time_domain(); }
    [[nodiscard]] eth::TransmitCapabilities transmit_capabilities() const noexcept override
    {
        return inner_.transmit_capabilities();
    }
    std::size_t release_before(SimTime now, eth::FrameSink sink) override;
    eth::SendResult send(const eth::TimedFrame& frame) override;
    eth::SendResult send(const eth::TimedFrame& frame, std::uint64_t token) override;
    std::size_t release_events_before(SimTime now, eth::PortEventSink sink) override
    {
        return inner_.release_events_before(now, sink);
    }
    void set_wakeup(eth::Wakeup wakeup) override { inner_.set_wakeup(std::move(wakeup)); }

private:
    eth::Port& inner_;
    const BusConnection& connection_;
    const BusGate* bus_ = nullptr;
};

/// A LIN port of an ECU that keeps the ECU off the bus while it is not connected: what the node
/// sends (headers, frames, slave responses, the go-to-sleep command, wakeup pulses) does not go
/// to `inner` when TX is blocked, and the events of the bus do not reach the node when RX is
/// blocked. For the global ecu.connected gate, the results of a master's header that went out
/// pass even if the master went off later in the slot; the per-bus RX gate (ecu.bus.<net>.rx /
/// connected) is checked on on_response() for both master and slave. open() and resume() always
/// pass. `inner` and `connection` must outlive it.
class GatedLinPort final : public lin::LinPort, private lin::LinPortListener
{
public:
    GatedLinPort(lin::LinPort& inner, const BusConnection& connection, lin::LinRole role,
                 const BusGate* bus = nullptr) noexcept :
      inner_(inner), connection_(connection), role_(role), bus_(bus)
    {
    }
    GatedLinPort(const GatedLinPort&) = delete;
    GatedLinPort& operator=(const GatedLinPort&) = delete;
    ~GatedLinPort() override { inner_.set_listener(nullptr); }

    enum class MasterStepSlot : std::uint8_t
    {
        None,        ///< No header/frame/sleep sent in this step
        MasterFrame, ///< Master-published frame sent via send_frame()
        SlaveHeader, ///< Slave-published header sent via send_header()
        GoToSleep,   ///< Go-to-sleep command sent
    };

    void set_bus(const BusGate* bus) noexcept { bus_ = bus; }

    /// Master (step thread only): total headers + frames that passed the TX gate so far.
    [[nodiscard]] std::uint64_t master_tx_count() const noexcept { return master_tx_count_; }
    /// Master (step thread only): resets and returns what LinMaster::step() sent in this step.
    [[nodiscard]] MasterStepSlot take_master_step_slot() noexcept
    {
        const MasterStepSlot slot = master_step_slot_;
        master_step_slot_ = MasterStepSlot::None;
        return slot;
    }
    /// Slave (step thread only): drains and counts responses passed through respond() whose
    /// header_time is strictly before `now`, committing them deterministically on the step thread.
    [[nodiscard]] std::uint64_t commit_slave_tx_before(SimTime now);

    void set_listener(lin::LinPortListener* listener) override
    {
        listener_ = listener;
        inner_.set_listener(listener != nullptr ? this : nullptr);
    }
    void open() override { inner_.open(); }
    void send_header(SimTime now, lin::LinId id, std::uint8_t data_length, lin::LinChecksumModel checksum_model) override;
    void send_frame(SimTime now, const lin::LinFrame& frame) override;
    void send_go_to_sleep(SimTime now) override;
    void respond(SimTime header_time, const lin::LinFrame& frame) override;
    void send_wakeup(SimTime now) override;
    void resume() override { inner_.resume(); }

private:
    void on_header(SimTime time, lin::LinId id) override;
    void on_response(SimTime header_time, const lin::LinFrame& frame, lin::LinResultStatus status) override;
    void on_go_to_sleep(SimTime time) override;
    void on_wakeup(SimTime time) override;

    static constexpr int kNone = -1;

    lin::LinPort& inner_;
    const BusConnection& connection_;
    lin::LinRole role_;
    const BusGate* bus_ = nullptr;
    lin::LinPortListener* listener_ = nullptr;
    /// Master: the identifier of the header (or own frame) of the current slot if it went out,
    /// else kNone. Set on the step thread; read where the port reports.
    std::atomic<int> sent_{kNone};
    /// Master (step thread only): frames/headers accepted by the TX gate, and the kind of slot
    /// initiated in the current step.
    std::uint64_t master_tx_count_ = 0;
    MasterStepSlot master_step_slot_ = MasterStepSlot::None;
    /// Slave: header timestamps of responses accepted by the TX gate on the port callback thread,
    /// drained strictly for `header_time < now` on the step thread by commit_slave_tx_before().
    std::mutex slave_tx_mutex_;
    std::vector<SimTime> slave_tx_times_;
};

/// What a J1939 network does when its ECU comes back, as its NetworkOptions::on_reconnect says
/// (j1939::OnReconnect): by default each node with a NAME that has started address claiming
/// sends a Request for Address Claimed to all nodes, which it answers itself with its Address
/// Claimed (or Cannot Claim) and the other nodes answer with theirs. The node keeps its address
/// and state; a contention is then resolved as for any claim. Call it in a step.
void announce_again(j1939::Network& network);

} // namespace vehicle_sil::detail
