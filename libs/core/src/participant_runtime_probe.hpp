// SPDX-License-Identifier: MIT
//
// A way for tests to stand at the places where startup or shutdown and the SIL Kit
// thread can overtake each other, so that a test decides the order instead of the scheduler.
// Internal to vehicle_sil::core and not installed: nothing but the tests of the library sets a
// probe. Without one, each place costs one atomic load.
#pragma once

#include <functional>
#include <string>

namespace vehicle_sil::detail {

enum class StartProbePoint
{
    /// On the SIL Kit thread, in the starting handler (no virtual time), after the runtime has
    /// noted that the handler ran. The state is ReadyToRun; SIL Kit sets Running after the
    /// handler has returned.
    StartingHandlerEntered,
    /// On the thread that calls start(), in every round of its wait: after it has read whether
    /// the starting handler (or a step) ran, and before it reads the lifecycle state.
    BetweenFlagsAndState,
    /// On the thread that calls start(), after StartLifecycle() has returned and before the
    /// runtime notes that SIL Kit takes a reported error from now on.
    AfterStartLifecycle,
    /// On the controller's SIL Kit thread after the final sync callback, before processing Stop.
    AfterStopSync,
    /// On the caller thread at the start of accept_individual_stop_guarded(), before invoking
    /// `with_gate` (outside all locks).
    BeforeIndividualStopGate,
};

using StartProbe = std::function<void(StartProbePoint)>;
/// Optional test hook invoked inside ParticipantRuntime::is_peer_disconnected_confirmed() after
/// querying SIL Kit's SystemMonitor. Returning true reports the participant as still connected;
/// throwing simulates a SystemMonitor query error (leaving disconnect unconfirmed).
using MonitorConnectedProbe = std::function<bool(const std::string& participant, bool real_connected)>;

/// Sets the probe of every ParticipantRuntime in this process, or removes it (nullptr). The
/// probe must outlive every runtime that could call it: set it before the runtime is created,
/// remove it after the runtime is destroyed. The probe is called from two threads.
void set_start_probe(const StartProbe* probe) noexcept;
void set_monitor_connected_probe(const MonitorConnectedProbe* probe) noexcept;

} // namespace vehicle_sil::detail
