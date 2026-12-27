// SPDX-License-Identifier: MIT
//
// vehicle_sil_launch run: what one run has of SIL Kit, with the hub that it serves, as one thing
// with one owner (Runner::run(), as RunConnection in runner_impl.hpp), which the closing thread takes over
// at the end (RunnerImpl::close_connection()). No dependencies but run_close.hpp: the order and the
// lifetime are tested as written, with parts that only note when they go.
#pragma once

#include "vehicle_sil/runner/detail/run_close.hpp"

#include <chrono>
#include <cstdlib>
#include <functional>
#include <thread>
#include <memory>
#include <optional>
#include <type_traits>
#include <utility>

namespace vehicle_sil::runner::detail {

/// Default placeholder when a ConnectionOf instantiation does not host an in-process CAN simulator.
struct NoCanSimulator
{
};

/// The hub of a run and the SIL Kit objects that the run makes for it, in the order of their
/// making: the registry, the controller (the launcher's participant), the optional in-process CAN
/// simulator, and the hub's transport on the controller's participant. They go in the reverse
/// order (close(), and the destructor): the transport first (it tells the hub that every link has
/// ended, and it uses the controller's participant), then the CAN simulator (stops stepping and
/// disconnects before controller and registry teardown), then the controller, then the registry;
/// the hub last, when its last holder lets go of it.
///
/// Lifetime: Runner::run() makes one and is its only holder while the run lasts. At the end it
/// gives it to the closing thread (close_connection_within()), and touches it no more. If that
/// thread is left at its limit, it alone keeps these objects and its share of the hub, for as long
/// as it takes.
///
/// The hub is shared (not a member by value) because others hold it too, each for itself: the
/// Runner, whose parts use it until they are destroyed (the scenario's port, the samples' tap),
/// and whoever was given it by ControlEndpoint::start() or before_start (a control server). A
/// holder of the hub holds the hub only: it never keeps the SIL Kit objects.
///
/// Threads: no lock. One thread at a time: the main thread until the hand-over, then the closing
/// thread.
template <class Hub, class Registry, class Controller, class Transport, class CanSimulator = NoCanSimulator>
struct ConnectionOf
{
    explicit ConnectionOf(std::shared_ptr<Hub> served) : hub(std::move(served)) {}
    ~ConnectionOf() { close(); }
    ConnectionOf(const ConnectionOf&) = delete;
    ConnectionOf& operator=(const ConnectionOf&) = delete;

    /// Destroys the transport, the optional CAN simulator, the controller and the registry, in
    /// this order; the hub stays. Each may wait (SIL Kit joins the thread of its connections).
    /// Idempotent.
    void close() noexcept
    {
        transport.reset();
        can_simulator.reset();
        controller.reset();
        registry.reset();
    }

    // In the order of their making. close() is what fixes the order in which they go; the order
    // of the members agrees with it.
    const std::shared_ptr<Hub> hub;
    std::unique_ptr<Registry> registry;
    std::unique_ptr<Controller> controller;
    std::unique_ptr<CanSimulator> can_simulator;
    std::unique_ptr<Transport> transport;
};

/// The environment variable that delays the close of a run's connection in a build with
/// VEHICLE_SIL_FAULT_INJECTION (tests only; fault_close_delay()).
inline constexpr const char* kFaultCloseDelayVariable = "VEHICLE_SIL_FAULT_CLOSE_DELAY_MS";

/// How long the closing thread waits before it closes (close_connection_within()): in a build
/// with VEHICLE_SIL_FAULT_INJECTION (a CMake option for tests, never in a release), the
/// milliseconds of kFaultCloseDelayVariable, so that a test can make a real run whose connection
/// does not close within its limit (OutcomeClose::not_closed_ms) by the real way. 0 in every
/// other build, and without the variable or with a value that is not a whole number from 1 to
/// one hour.
[[nodiscard]] inline std::chrono::milliseconds fault_close_delay()
{
#ifdef VEHICLE_SIL_FAULT_INJECTION
    const char* const text = std::getenv(kFaultCloseDelayVariable);
    if (text == nullptr || *text == '\0')
    {
        return std::chrono::milliseconds(0);
    }
    char* end = nullptr;
    const long long ms = std::strtoll(text, &end, 10);
    return *end == '\0' && ms > 0 && ms <= 3'600'000 ? std::chrono::milliseconds(ms) : std::chrono::milliseconds(0);
#else
    return std::chrono::milliseconds(0);
#endif
}

/// Closes `connection` (ConnectionOf::close()) on a thread of its own and waits for it as
/// close_within() does. The caller gives its hold away: from here on the closing thread is the
/// only one that touches the connection, and the connection lives until that thread has ended,
/// also if it is left (the result is not empty) and whatever the caller destroys meanwhile.
/// `before_close`: optional callback executed on the closing thread with `*connection` right before
/// `delay` and `close()` (sharing the same `limit` and `interrupted` bound); must not reference
/// caller-owned state that may be destroyed if the close is left.
/// `delay`: the closing thread waits this long before `close()` (fault_close_delay(); 0 in a product build).
template <class Connection>
[[nodiscard]] std::optional<CloseLeft> close_connection_within(
  std::shared_ptr<Connection> connection, std::chrono::milliseconds limit, std::chrono::milliseconds poll,
  const std::function<bool()>& interrupted, std::chrono::milliseconds delay = std::chrono::milliseconds(0),
  std::type_identity_t<std::function<void(const Connection&)>> before_close = {})
{
    return close_within(
      [closing = std::move(connection), delay, before_close = std::move(before_close)] {
          if (before_close)
          {
              before_close(*closing);
          }
          if (delay.count() > 0)
          {
              std::this_thread::sleep_for(delay);
          }
          closing->close();
      },
      limit, poll, interrupted);
}

} // namespace vehicle_sil::runner::detail
