// SPDX-License-Identifier: MIT
#include "vehicle_sil/ecu/detail/bus_connection.hpp"

#include <string>

namespace vehicle_sil::detail {

void BusConnection::begin_step(SimTime now)
{
    const std::lock_guard lock(mutex_);
    now_ = now;
}

bool BusConnection::connected() const
{
    const std::lock_guard lock(mutex_);
    return current_;
}

bool BusConnection::connected_for(SimTime time) const
{
    const std::lock_guard lock(mutex_);
    return changed_at_ && time <= *changed_at_ ? previous_ : current_;
}

BusGate* BusConnection::find_bus_locked(std::string_view network) const noexcept
{
    for (const auto& bus : buses_)
    {
        if (bus->name == network)
        {
            return bus.get();
        }
    }
    return nullptr;
}

const BusGate* BusConnection::register_bus(std::string_view network, bool* added)
{
    if (added != nullptr)
    {
        *added = false;
    }
    if (network.empty())
    {
        return nullptr;
    }
    const std::lock_guard lock(mutex_);
    if (BusGate* existing = find_bus_locked(network))
    {
        return existing;
    }
    buses_.push_back(std::make_unique<BusGate>(std::string(network)));
    if (added != nullptr)
    {
        *added = true;
    }
    return buses_.back().get();
}

std::vector<std::string> BusConnection::bus_names() const
{
    const std::lock_guard lock(mutex_);
    std::vector<std::string> names;
    names.reserve(buses_.size());
    for (const auto& bus : buses_)
    {
        names.push_back(bus->name);
    }
    return names;
}

bool BusConnection::bus_connected(std::string_view network) const
{
    const std::lock_guard lock(mutex_);
    const BusGate* bus = find_bus_locked(network);
    return bus == nullptr || bus->connected.load(std::memory_order_acquire);
}

bool BusConnection::bus_tx(std::string_view network) const
{
    const std::lock_guard lock(mutex_);
    const BusGate* bus = find_bus_locked(network);
    return bus == nullptr || bus->tx.load(std::memory_order_acquire);
}

bool BusConnection::bus_rx(std::string_view network) const
{
    const std::lock_guard lock(mutex_);
    const BusGate* bus = find_bus_locked(network);
    return bus == nullptr || bus->rx.load(std::memory_order_acquire);
}

void BusConnection::set_bus_connected(std::string_view network, bool value)
{
    const std::lock_guard lock(mutex_);
    if (BusGate* bus = find_bus_locked(network))
    {
        bus->connected.store(value, std::memory_order_release);
    }
}

void BusConnection::set_bus_tx(std::string_view network, bool value)
{
    const std::lock_guard lock(mutex_);
    if (BusGate* bus = find_bus_locked(network))
    {
        bus->tx.store(value, std::memory_order_release);
    }
}

void BusConnection::set_bus_rx(std::string_view network, bool value)
{
    const std::lock_guard lock(mutex_);
    if (BusGate* bus = find_bus_locked(network))
    {
        bus->rx.store(value, std::memory_order_release);
    }
}

bool BusConnection::can_tx(const BusGate* bus) const
{
    if (!connected())
    {
        return false;
    }
    return bus == nullptr || (bus->connected.load(std::memory_order_acquire) && bus->tx.load(std::memory_order_acquire));
}

bool BusConnection::bus_can_rx(const BusGate* bus) noexcept
{
    return bus == nullptr || (bus->connected.load(std::memory_order_acquire) && bus->rx.load(std::memory_order_acquire));
}

bool BusConnection::can_rx(const BusGate* bus, SimTime time) const
{
    return connected_for(time) && bus_can_rx(bus);
}

void BusConnection::declare(control::Agent& agent)
{
    agent.input(
        std::string(kConnectedVariable), [this] { return connected(); },
        [this, &agent](bool value) {
            if (value == connected())
            {
                return;
            }
            set(value);
            agent.log(control::EventLevel::Info,
                      value ? "connected to its buses again (ecu.connected true)"
                            : "disconnected from its buses (ecu.connected false): what it sends does not leave, what the "
                              "buses carry does not reach it");
        },
        {.description = "on its buses; false: off all of them (CAN, LIN and Ethernet), its steps go on"});
}

void BusConnection::declare_buses(control::Agent& agent)
{
    std::vector<BusGate*> gates;
    {
        const std::lock_guard lock(mutex_);
        gates.reserve(buses_.size());
        for (const auto& bus : buses_)
        {
            gates.push_back(bus.get());
        }
    }
    // Pre-check all bus variable names before registering any of them so a direct clash on the
    // agent leaves schema() untouched (atomic registration, no duplicate entries in describe()).
    const auto& existing = agent.schema();
    for (const BusGate* gate : gates)
    {
        const std::string& net = gate->name;
        const std::string names[3]{bus_connected_variable(net), bus_tx_variable(net), bus_rx_variable(net)};
        for (const std::string& name : names)
        {
            for (const auto& info : existing)
            {
                if (info.name == name)
                {
                    throw std::invalid_argument("vehicle_sil::control::Agent: variable '" + name +
                                                "' is declared twice: give each variable of the agent its own name");
                }
            }
        }
    }
    for (BusGate* gate : gates)
    {
        const std::string& net = gate->name;
        agent.pre_step_input(
            bus_connected_variable(net),
            [gate] { return gate->connected.load(std::memory_order_acquire); },
            [gate, &agent](bool value) {
                if (gate->connected.exchange(value, std::memory_order_acq_rel) == value)
                {
                    return;
                }
                agent.log(control::EventLevel::Info,
                          value ? "bus \"" + gate->name + "\" connected again (" + bus_connected_variable(gate->name) +
                                      " true)"
                                : "bus \"" + gate->name + "\" disconnected (" + bus_connected_variable(gate->name) +
                                      " false): TX and RX blocked on this bus");
            },
            {.description = "connected to bus " + net + "; false: blocks TX and RX on this bus"});
        agent.pre_step_input(
            bus_tx_variable(net),
            [gate] { return gate->tx.load(std::memory_order_acquire); },
            [gate, &agent](bool value) {
                if (gate->tx.exchange(value, std::memory_order_acq_rel) == value)
                {
                    return;
                }
                agent.log(control::EventLevel::Info,
                          value ? "bus \"" + gate->name + "\" TX enabled (" + bus_tx_variable(gate->name) + " true)"
                                : "bus \"" + gate->name + "\" TX blocked (" + bus_tx_variable(gate->name) + " false)");
            },
            {.description = "transmit gate on bus " + net + "; false: blocks TX on this bus"});
        agent.pre_step_input(
            bus_rx_variable(net),
            [gate] { return gate->rx.load(std::memory_order_acquire); },
            [gate, &agent](bool value) {
                if (gate->rx.exchange(value, std::memory_order_acq_rel) == value)
                {
                    return;
                }
                agent.log(control::EventLevel::Info,
                          value ? "bus \"" + gate->name + "\" RX enabled (" + bus_rx_variable(gate->name) + " true)"
                                : "bus \"" + gate->name + "\" RX blocked (" + bus_rx_variable(gate->name) + " false)");
            },
            {.description = "receive gate on bus " + net + "; false: blocks RX on this bus"});
    }
}

void BusConnection::set(bool connected)
{
    bool came_back = false;
    {
        const std::lock_guard lock(mutex_);
        if (connected == current_)
        {
            return;
        }
        if (!now_)
        {
            // Before the first step: set the starting state without recording a change time or reconnect.
            current_ = connected;
            previous_ = connected;
            return;
        }
        const SimTime now = *now_;
        if (changed_at_ != now)
        {
            // The first change in this step: what was before it stays for the events up to now.
            previous_ = current_;
            changed_at_ = now;
        }
        current_ = connected;
        // Back from off (not off and on again within this step), once per step.
        came_back = connected && !previous_ && reconnected_at_ != now;
        if (came_back)
        {
            reconnected_at_ = now;
        }
    }
    if (came_back && on_reconnect_)
    {
        on_reconnect_();
    }
}

std::size_t GatedCanPort::release_before(SimTime now, can::FrameSink sink)
{
    std::size_t passed = 0;
    inner_.release_before(now, [&](const can::TimedFrame& frame) {
        if (connection_.can_rx(bus_, frame.time))
        {
            ++passed;
            sink(frame);
        }
    });
    return passed;
}

can::SendResult GatedCanPort::send(const can::TimedFrame& frame)
{
    return send(frame, 0);
}

can::SendResult GatedCanPort::send(const can::TimedFrame& frame, std::uint64_t token)
{
    return connection_.can_tx(bus_) ? inner_.send(frame, token) : can::SendResult::Failed;
}

std::size_t GatedEthPort::release_before(SimTime now, eth::FrameSink sink)
{
    std::size_t passed = 0;
    inner_.release_before(now, [&](const eth::TimedFrame& frame) {
        if (connection_.can_rx(bus_, frame.time))
        {
            ++passed;
            sink(frame);
        }
    });
    return passed;
}

eth::SendResult GatedEthPort::send(const eth::TimedFrame& frame)
{
    return send(frame, 0);
}

eth::SendResult GatedEthPort::send(const eth::TimedFrame& frame, std::uint64_t token)
{
    return connection_.can_tx(bus_) ? inner_.send(frame, token) : eth::SendResult::Failed;
}

void GatedLinPort::send_header(SimTime now, lin::LinId id, std::uint8_t data_length, lin::LinChecksumModel checksum_model)
{
    // Before the call: the virtual bus answers from inside it. Snapshot the per-bus RX gate at
    // header send time so a mid-slot gate toggle behaves identically on LocalBench and SIL Kit.
    const bool passes = connection_.can_tx(bus_);
    const bool passes_rx = passes && BusConnection::bus_can_rx(bus_);
    sent_.store(passes_rx ? static_cast<int>(id) : kNone, std::memory_order_release);
    master_step_slot_ = MasterStepSlot::SlaveHeader;
    if (passes)
    {
        ++master_tx_count_;
        inner_.send_header(now, id, data_length, checksum_model);
    }
}

void GatedLinPort::send_frame(SimTime now, const lin::LinFrame& frame)
{
    // Master-published frame: its own TX completion arrives via on_response() and is governed by
    // the TX gate only (not blocked by per-bus rx == false).
    const bool passes = connection_.can_tx(bus_);
    sent_.store(passes ? static_cast<int>(frame.id) : kNone, std::memory_order_release);
    master_step_slot_ = MasterStepSlot::MasterFrame;
    if (passes)
    {
        ++master_tx_count_;
        inner_.send_frame(now, frame);
    }
}

void GatedLinPort::send_go_to_sleep(SimTime now)
{
    sent_.store(kNone, std::memory_order_release);
    master_step_slot_ = MasterStepSlot::GoToSleep;
    if (connection_.can_tx(bus_))
    {
        inner_.send_go_to_sleep(now);
    }
}

void GatedLinPort::respond(SimTime header_time, const lin::LinFrame& frame)
{
    if (connection_.can_tx(bus_))
    {
        {
            const std::lock_guard lock(slave_tx_mutex_);
            slave_tx_times_.push_back(header_time);
        }
        inner_.respond(header_time, frame);
    }
}

std::uint64_t GatedLinPort::commit_slave_tx_before(SimTime now)
{
    std::uint64_t committed = 0;
    const std::lock_guard lock(slave_tx_mutex_);
    std::size_t keep = 0;
    for (std::size_t i = 0; i < slave_tx_times_.size(); ++i)
    {
        if (slave_tx_times_[i] < now)
        {
            ++committed;
        }
        else
        {
            slave_tx_times_[keep++] = slave_tx_times_[i];
        }
    }
    slave_tx_times_.resize(keep);
    return committed;
}

void GatedLinPort::send_wakeup(SimTime now)
{
    if (connection_.can_tx(bus_))
    {
        inner_.send_wakeup(now);
    }
}

void GatedLinPort::on_header(SimTime time, lin::LinId id)
{
    if (listener_ != nullptr && connection_.can_rx(bus_, time))
    {
        listener_->on_header(time, id);
    }
}

void GatedLinPort::on_response(SimTime header_time, const lin::LinFrame& frame, lin::LinResultStatus status)
{
    // Master: send_frame() snapshots can_tx() and send_header() snapshots can_tx() && bus_can_rx()
    // into sent_, so master TX completions pass under rx-only block and mid-slot toggles stay deterministic.
    // Slave: both global connected_for(header_time) and per-bus RX gate apply.
    const bool passes = role_ == lin::LinRole::Master
                            ? sent_.load(std::memory_order_acquire) == static_cast<int>(frame.id)
                            : connection_.can_rx(bus_, header_time);
    if (listener_ != nullptr && passes)
    {
        listener_->on_response(header_time, frame, status);
    }
}

void GatedLinPort::on_go_to_sleep(SimTime time)
{
    if (listener_ != nullptr && connection_.can_rx(bus_, time))
    {
        listener_->on_go_to_sleep(time);
    }
}

void GatedLinPort::on_wakeup(SimTime time)
{
    if (listener_ != nullptr && connection_.can_rx(bus_, time))
    {
        listener_->on_wakeup(time);
    }
}

void announce_again(j1939::Network& network)
{
    if (network.on_reconnect() == j1939::OnReconnect::Nothing)
    {
        return;
    }
    for (std::size_t i = 0; i < network.node_count(); ++i)
    {
        j1939::Node& node = network.node(i);
        if (node.name() && node.address_state() != j1939::AddressState::NotStarted)
        {
            static_cast<void>(node.request(j1939::kPgnAddressClaimed, j1939::kGlobalAddress));
        }
    }
}

} // namespace vehicle_sil::detail
