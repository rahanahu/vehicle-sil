// SPDX-License-Identifier: MIT
//
// The clients' service of the control server (internal).
#pragma once

#include "audit.hpp"
#include "auth.hpp"
#include "vehicle_sil/control/hub.hpp"
#include "vehicle_sil/control_grpc/server.hpp"
#include "vehicle_sil/control_grpc/simulation_monitor.hpp"

#include <grpcpp/grpcpp.h>
#include <grpcpp/impl/service_type.h>

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <deque>
#include <functional>
#include <memory>
#include <mutex>

namespace vehicle_sil::control_grpc {
class SimulationMonitor;
} // namespace vehicle_sil::control_grpc

namespace vehicle_sil::control_grpc::detail {

/// Refreshes an unobserved `cached.first_step` from `hub` only when the live peer has the exact
/// same `(connection_id, incarnation)`, avoiding full peer/schema copies and preventing ABA leakage
/// across `forget_peer()` re-registration where `generation` resets while `connection_id` stays unique.
inline void refresh_unobserved_first_step(const control::Hub& hub, control::PeerInfo& cached)
{
    if (cached.first_step.has_value() || cached.connection_id == 0)
    {
        return;
    }
    const auto latest = hub.latest_of({cached.participant});
    if (!latest.empty() && latest[0].connection_id == cached.connection_id
        && latest[0].incarnation == cached.incarnation && latest[0].first_step.has_value())
    {
        cached.first_step = latest[0].first_step;
    }
}

/// The monitor's snapshots a Watch holds until its stream takes them, in order. Beyond
/// `capacity`, the oldest is dropped and counted (Update.dropped). Thread safe.
class SnapshotQueue
{
public:
    explicit SnapshotQueue(std::size_t capacity) : capacity_(capacity) {}

    void push(const SimulationSnapshot& snapshot)
    {
        const std::lock_guard lock(mutex_);
        if (snapshots_.size() >= capacity_)
        {
            snapshots_.pop_front(); // a slow client misses intermediate states
            ++dropped_;
        }
        snapshots_.push_back(snapshot);
    }
    /// Everything held, oldest first.
    [[nodiscard]] std::deque<SimulationSnapshot> take()
    {
        std::deque<SimulationSnapshot> out;
        const std::lock_guard lock(mutex_);
        out.swap(snapshots_);
        return out;
    }
    /// Snapshots dropped so far.
    [[nodiscard]] std::uint64_t dropped() const
    {
        const std::lock_guard lock(mutex_);
        return dropped_;
    }

private:
    mutable std::mutex mutex_;
    std::size_t capacity_;
    std::deque<SimulationSnapshot> snapshots_;
    std::uint64_t dropped_ = 0;
};

struct ControlServiceHandle
{
    std::unique_ptr<grpc::Service> service;
    /// Closes every active Watch subscription so its poll() wakes immediately on shutdown.
    /// Must only be called while `service` is alive.
    std::function<void()> close_watches;
    /// Waits bounded for a post-end GetSnapshot or client watch teardown.
    std::function<void(std::chrono::milliseconds, const std::function<bool()>&)> wait_for_final_snapshot;
};

/// ControlService. `monitor` is nullptr without ServerOptions::time.
ControlServiceHandle make_control_service(control::Hub& hub, const ServerOptions& options, SimulationMonitor* monitor,
                                          const std::atomic<bool>& stopping, const Authorizer& auth, const AuditLog& audit);

} // namespace vehicle_sil::control_grpc::detail
