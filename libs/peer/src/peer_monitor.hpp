// SPDX-License-Identifier: MIT
//
// The monitoring outputs of a Peer's control agent (PeerOptions::monitor). Internal to
// vehicle_sil::peer.
#pragma once

#include "vehicle_sil/control/agent.hpp"
#include "vehicle_sil/peer/peer.hpp"

#include <chrono>
#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <utility>
#include <vector>

namespace vehicle_sil::detail {

struct MonitoredRawCan
{
    std::string code_name;
    std::string simulation_name;
    can::RawChannel* channel = nullptr;
};

struct MonitoredLin
{
    std::string code_name;
    std::string simulation_name;
    GatedLinPort* gate = nullptr;
    lin::LinMaster* master = nullptr;
    lin::LinSlave* slave = nullptr;
};

struct MonitoredEth
{
    std::string code_name;
    std::string simulation_name;
    eth::Channel* channel = nullptr;
};

struct PeerMonitorSources
{
    std::vector<MonitoredRawCan> raw_channels;
    std::vector<MonitoredLin> lin_nodes;
    std::vector<MonitoredEth> ethernet_channels;
};

PeerMonitorSources peer_monitor_sources(Peer& peer);

/// What the monitoring keeps between steps. Used on the step thread only (and by the outputs'
/// getters, which run in the samples on the step thread).
struct PeerMonitor
{
    using Wall = std::chrono::steady_clock;

    struct NodeWatch
    {
        std::string name;
        j1939::Node* node = nullptr;
        j1939::AddressState state{};
        j1939::Address address{};
    };

    struct LinWatch
    {
        GatedLinPort* gate = nullptr;
        lin::LinMaster* master = nullptr;
        lin::LinSlave* slave = nullptr;
        std::uint64_t frames_sent = 0;
        std::uint64_t frames_received = 0;
        std::uint64_t prev_completed = 0;
        std::uint64_t prev_responses_ok = 0;
        bool active_slot_is_slave = false;
    };

    std::vector<NodeWatch> nodes;
    std::vector<LinWatch> lin_nodes;
    std::uint64_t steps = 0;
    SimTime now{};
    Wall::time_point app_begin{};
    double app_us_max = 0.0;
    std::optional<std::pair<SimTime, Wall::time_point>> speed_ref;

    /// Before the application of a step (after the agent applied the writes).
    void before_step() { app_begin = Wall::now(); }
    /// Immediately before the LIN nodes' step(now), on the step thread.
    void before_lin_step();
    /// After the application and the LIN nodes of the step at `t`, before the agent samples:
    /// counts the step, measures it, commits deterministic LIN counters, and logs node address changes.
    void after_step(SimTime t, control::Agent& agent);
    /// Simulation seconds per wall-clock second since the previous sample.
    double speed();
};

/// Checks that none of the monitoring outputs of `peer` clash with a variable already in `agent`.
/// std::invalid_argument (starting with `who`) on clash; modifies nothing.
void check_peer_monitoring(Peer& peer, const control::Agent& agent, const std::string& who);

/// Adds the monitoring outputs of `peer` (its J1939 networks and their nodes as they are now)
/// to `agent`, after the variables it has. std::invalid_argument (starting with `who`) if a
/// variable has the name of one of them; nothing is added then.
std::shared_ptr<PeerMonitor> add_peer_monitoring(Peer& peer, control::Agent& agent, const std::string& who);

} // namespace vehicle_sil::detail
