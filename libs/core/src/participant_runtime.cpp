// SPDX-License-Identifier: MIT
#include "vehicle_sil/core/participant_runtime.hpp"

#include "participant_create.hpp"
#include "participant_runtime_checks.hpp"
#include "participant_runtime_probe.hpp"
#include "vehicle_sil/trace/trace.hpp"

#include <silkit/services/orchestration/all.hpp>
#include <silkit/services/orchestration/string_utils.hpp>

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <exception>
#include <iostream>
#include <memory>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <utility>
#include <vector>

namespace vehicle_sil {
namespace {

namespace orch = SilKit::Services::Orchestration;

bool is_terminal_or_stopping(orch::ParticipantState state) noexcept
{
    switch (state)
    {
    case orch::ParticipantState::Stopping:
    case orch::ParticipantState::Stopped:
    case orch::ParticipantState::Error:
    case orch::ParticipantState::ShuttingDown:
    case orch::ParticipantState::Shutdown:
    case orch::ParticipantState::Aborting:
        return true;
    default:
        return false;
    }
}

bool is_controller_ready(const PeerStatus& status) noexcept
{
    return status.state == orch::ParticipantState::ReadyToRun || status.state == orch::ParticipantState::Running;
}

struct CompleteSimulationStepOnExit
{
    orch::ITimeSyncService* time_sync;
    bool enabled = true; // false: a StepHold keeps the step until release_step()

    ~CompleteSimulationStepOnExit()
    {
        if (!enabled)
        {
            return;
        }
        try
        {
            time_sync->CompleteSimulationStep();
        }
        catch (const std::exception&)
        {
            // Only queues a task; nothing to recover if even that fails.
        }
    }
};

/// Only tests set one (participant_runtime_probe.hpp).
std::atomic<const detail::StartProbe*> g_start_probe{nullptr};
std::atomic<const detail::MonitorConnectedProbe*> g_monitor_connected_probe{nullptr};

void start_probe(detail::StartProbePoint point)
{
    if (const auto* probe = g_start_probe.load(std::memory_order_acquire))
    {
        (*probe)(point);
    }
}

} // namespace

namespace detail {

void set_start_probe(const StartProbe* probe) noexcept
{
    g_start_probe.store(probe, std::memory_order_release);
}

void set_monitor_connected_probe(const MonitorConnectedProbe* probe) noexcept
{
    g_monitor_connected_probe.store(probe, std::memory_order_release);
}

std::string step_width_error(std::chrono::nanoseconds given, SimDuration own, SimTime now)
{
    if (given == own)
    {
        return {};
    }
    // SIL Kit cut the step (dynamic simulation steps).
    return "SIL Kit gave this participant a step of " + std::to_string(given.count()) + " ns at t=" + std::to_string(to_ns(now)) +
           " ns, not its own " + std::to_string(std::chrono::nanoseconds(own).count()) +
           " ns: this participant's SIL Kit configuration asks for dynamic simulation steps itself, or does not opt out "
           "while another participant asks for them. Set "
           R"("Experimental":{"TimeSynchronization":{"DynamicSimulationStep":false}})"
           " in that configuration, or pass none (the default configuration has it)";
}

} // namespace detail

bool is_running(const PeerStatus& status) noexcept
{
    return status.state == orch::ParticipantState::Running;
}

bool has_finished(const PeerStatus& status) noexcept
{
    return status.state && is_terminal_or_stopping(*status.state);
}

namespace detail {

bool is_name_in_use(std::string_view what) noexcept
{
    return what.find(kNameInUseText) != std::string_view::npos;
}

bool is_join_timeout(std::string_view what) noexcept
{
    return what.find(kJoinTimeoutText) != std::string_view::npos;
}

std::unique_ptr<SilKit::IParticipant> create_participant_retrying(const ParticipantFactory& create, const std::string& name,
                                                                  std::chrono::milliseconds name_in_use_wait,
                                                                  const Notice& notice)
{
    if (name_in_use_wait < std::chrono::milliseconds::zero())
    {
        throw std::invalid_argument("name_in_use_wait must not be negative");
    }
    // Fixed here: a join timeout (about 10 s) that is retried does not give the name more time.
    const auto give_up = std::chrono::steady_clock::now() + name_in_use_wait;
    bool join_retried = false;
    for (;;)
    {
        try
        {
            return create();
        }
        catch (const std::exception& e)
        {
            const std::string what = e.what();
            if (is_join_timeout(what))
            {
                // Once in all: the participant that did not reply has usually just ended, and the
                // registry has seen its end by the time the second attempt asks.
                if (join_retried)
                {
                    throw SilKit::ProtocolError(
                        what + " (participant \"" + name +
                        "\" timed out a second time after it was created once more: a participant that the "
                        "registry lists does not reply; check that the participants this message names are "
                        "running and can be reached from this computer, or end them)");
                }
                join_retried = true;
                notice("participant \"" + name +
                       "\" timed out joining the simulation and is created once more (a participant that had "
                       "just ended was probably still on the registry's list): " +
                       what);
            }
            else if (!is_name_in_use(what))
            {
                throw;
            }
            else if (std::chrono::steady_clock::now() >= give_up)
            {
                throw NameInUseError(
                    what + " (the registry refused the name \"" + name + "\" for " + std::to_string(name_in_use_wait.count()) +
                    " ms: another participant of this simulation uses it, or the registry has not yet seen the end of "
                    "an earlier participant with this name; give each participant a name of its own, or end the other "
                    "one)");
            }
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(50));
    }
}

} // namespace detail

std::unique_ptr<SilKit::IParticipant> create_participant(std::shared_ptr<SilKit::Config::IParticipantConfiguration> config,
                                                         const std::string& name, const std::string& registry_uri,
                                                         std::chrono::milliseconds name_in_use_wait)
{
    return detail::create_participant_retrying(
        [&] { return SilKit::CreateParticipant(config, name, registry_uri); }, name, name_in_use_wait,
        [](std::string_view text) {
            // One write: output of other threads (SIL Kit's log, the ECU) does not land inside the line.
            std::string line = "vehicle_sil: ";
            line.append(text).push_back('\n');
            std::cerr << line;
        });
}

ParticipantRuntime::ParticipantRuntime(ParticipantRuntimeOptions options) :
  options_(std::move(options))
{
    if (options_.participant_name.empty())
    {
        throw std::invalid_argument("participant_name must not be empty");
    }
    trace::set_process_name(options_.participant_name);
    // Validate before CreateParticipant(): once handlers that capture `this` are registered, a
    // throwing constructor would destroy members the SIL Kit threads may still use.
    if (options_.virtual_time)
    {
        const auto& vt = *options_.virtual_time;
        if (vt.step <= SimDuration::zero())
        {
            throw std::invalid_argument("virtual_time.step must be > 0");
        }
        if (vt.real_time_factor)
        {
            pacer_.emplace(*vt.real_time_factor); // validates the factor
        }
    }
    if (options_.wait_for_controller_ready)
    {
        if (options_.wait_for_controller_ready->empty())
        {
            throw std::invalid_argument("wait_for_controller_ready must not be empty");
        }
        if (options_.lifecycle_mode != LifecycleMode::Autonomous)
        {
            throw std::invalid_argument("wait_for_controller_ready requires LifecycleMode::Autonomous");
        }
        if (!options_.virtual_time)
        {
            throw std::invalid_argument("wait_for_controller_ready requires virtual_time");
        }
    }

    auto config = SilKit::Config::ParticipantConfigurationFromString(merged_participant_configuration(
        options_.participant_configuration, options_.participant_name, options_.registry_uri, options_.listen_on_network));
    participant_ = create_participant(config, options_.participant_name, options_.registry_uri, options_.name_in_use_wait);

    // Handlers registered below capture `this`. If a later call throws, destroy the
    // participant (which removes them) before the members they use go away.
    try
    {
        monitor_ = participant_->CreateSystemMonitor();
        // Only the participant status handler is used. ISystemMonitor::SetParticipantConnectedHandler
        // and SetParticipantDisconnectedHandler are not: in SIL Kit v5.0.8 they assign the handler
        // without synchronisation while the I/O thread may already be calling it (a data race found
        // with ThreadSanitizer, see docs/dependencies.md). A lost connection still shows up here as
        // ParticipantState::Error.
        monitor_->AddParticipantStatusHandler([this](const orch::ParticipantStatus& status) { on_status(status, false); });

        const auto mode = options_.lifecycle_mode == LifecycleMode::Coordinated ? orch::OperationMode::Coordinated
                                                                                 : orch::OperationMode::Autonomous;
        lifecycle_ = participant_->CreateLifecycleService({mode});
        // Always: also a participant that is given no handler has SIL Kit take its errors from
        // here on (open_error_reporting()). set_communication_ready_handler() and
        // set_communication_ready_handler_async() replace this one.
        if (options_.wait_for_controller_ready)
        {
            lifecycle_->SetCommunicationReadyHandlerAsync([this] {
                open_error_reporting();
                {
                    const std::lock_guard gate(communication_ready_gate_);
                    const bool skip =
                        communication_ready_disabled_ || steps_disabled_.load(std::memory_order_acquire);
                    if (!skip)
                    {
                        run_added_communication_ready();
                        if (!communication_ready_is_async_ && communication_ready_)
                        {
                            communication_ready_();
                        }
                    }
                    bool run_caller_async = false;
                    {
                        const std::lock_guard lock(communication_ready_mutex_);
                        if (skip || steps_disabled_.load(std::memory_order_acquire))
                        {
                            communication_ready_state_ = CommunicationReady::Completed;
                            try
                            {
                                lifecycle_->CompleteCommunicationReadyHandlerAsync();
                            }
                            catch (const std::exception&)
                            {
                            }
                        }
                        else if (communication_ready_is_async_)
                        {
                            communication_ready_state_ = CommunicationReady::Open;
                            run_caller_async = static_cast<bool>(communication_ready_);
                        }
                        else
                        {
                            communication_ready_state_ = CommunicationReady::CallerCompleted;
                        }
                    }
                    if (run_caller_async)
                    {
                        communication_ready_();
                    }
                }
                // Notify owner thread in start() (or stop()) so completion or shutdown proceeds promptly.
                wake_waiters();
            });
        }
        else
        {
            lifecycle_->SetCommunicationReadyHandler([this] {
                open_error_reporting();
                const std::lock_guard gate(communication_ready_gate_);
                if (!communication_ready_disabled_)
                {
                    run_added_communication_ready();
                }
            });
        }

        if (options_.virtual_time)
        {
            time_sync_ = lifecycle_->CreateTimeSyncService();
            // The asynchronous variant, completed at the end of the handler. SIL Kit runs no
            // other handler of this participant while the step runs (it runs the handlers on its
            // I/O thread). CompleteSimulationStep() defers the completion on that thread, behind
            // everything the step queued: the messages sent in the step, and also the messages
            // SIL Kit sends while it delivers those back to this participant (a LIN master's own
            // frame is generated when its header comes back to it). All of them go out before the
            // participant announces its next step. The blocking variant announces the next step
            // before that second round, and may even run the next step from a batch of received
            // messages before it.
            time_sync_->SetSimulationStepHandlerAsync(
                [this](std::chrono::nanoseconds now, std::chrono::nanoseconds duration) {
                    run_async_step(now, duration);
                },
                options_.virtual_time->step);
        }
        else
        {
            // Without time synchronisation no step proves that the lifecycle got to Running;
            // this handler does (start()). SIL Kit calls it only without a TimeSyncService.
            lifecycle_->SetStartingHandler([this] {
                starting_entered_.store(true, std::memory_order_release);
                wake_waiters();
                start_probe(detail::StartProbePoint::StartingHandlerEntered);
            });
        }
    }
    catch (...)
    {
        participant_.reset();
        throw;
    }
}

ParticipantRuntime::~ParticipantRuntime()
{
    stop("ParticipantRuntime destroyed");
    // Destroying the participant removes all handlers registered above before `this` dies.
    participant_.reset();
}

void ParticipantRuntime::set_step_handler(StepHandler handler)
{
    if (!time_sync_)
    {
        throw std::logic_error("ParticipantRuntime::set_step_handler() needs virtual_time");
    }
    if (started())
    {
        throw std::logic_error("ParticipantRuntime::set_step_handler() must be called before start()");
    }
    step_handler_ = std::move(handler);
}

void ParticipantRuntime::set_communication_ready_handler(std::function<void()> handler)
{
    if (started())
    {
        throw std::logic_error("ParticipantRuntime::set_communication_ready_handler() must be called before start()");
    }
    if (options_.wait_for_controller_ready)
    {
        communication_ready_ = std::move(handler);
        communication_ready_is_async_ = false;
        return;
    }
    lifecycle_->SetCommunicationReadyHandler([this, handler = std::move(handler)] {
        open_error_reporting();
        const std::lock_guard gate(communication_ready_gate_);
        if (communication_ready_disabled_)
        {
            return; // stop() has returned: what the handlers use may be gone
        }
        run_added_communication_ready();
        if (handler)
        {
            handler();
        }
    });
}

void ParticipantRuntime::add_communication_ready_handler(std::function<void()> handler)
{
    if (started())
    {
        throw std::logic_error("ParticipantRuntime::add_communication_ready_handler() must be called before start()");
    }
    // Run by the handler that SIL Kit has (the constructor's, or the one that was set).
    added_communication_ready_.push_back(std::move(handler));
}

void ParticipantRuntime::run_added_communication_ready()
{
    for (const auto& handler : added_communication_ready_)
    {
        std::string error;
        try
        {
            if (handler)
            {
                handler();
            }
            continue;
        }
        catch (const std::exception& e)
        {
            error = *e.what() != '\0' ? e.what() : "exception without message";
        }
        catch (...)
        {
            error = "unknown exception";
        }
        report_failure("CommunicationReady handler failed: " + error);
    }
}

void ParticipantRuntime::set_communication_ready_handler_async(std::function<void()> handler)
{
    if (started())
    {
        throw std::logic_error("ParticipantRuntime::set_communication_ready_handler_async() must be called before start()");
    }
    if (options_.wait_for_controller_ready)
    {
        communication_ready_ = std::move(handler);
        communication_ready_is_async_ = true;
        return;
    }
    communication_ready_ = std::move(handler);
    lifecycle_->SetCommunicationReadyHandlerAsync([this] {
        open_error_reporting();
        const std::lock_guard gate(communication_ready_gate_);
        const bool disabled = communication_ready_disabled_;
        if (!disabled)
        {
            run_added_communication_ready();
        }
        {
            // Before the handler: a thread it wakes may complete at once. The lock also orders
            // SIL Kit's own (unsynchronised) record of the call before the completing thread's
            // read of it.
            const std::lock_guard lock(communication_ready_mutex_);
            communication_ready_state_ = CommunicationReady::Open;
        }
        if (disabled)
        {
            // stop() has returned: nobody is told, so nobody would complete. Completed here, the
            // lifecycle goes on as after a handler that is not asynchronous, to where the stop
            // can reach it. SIL Kit only queues the transition, so this is fine from its handler.
            complete_communication_ready();
            return;
        }
        if (communication_ready_)
        {
            communication_ready_();
        }
    });
}

bool ParticipantRuntime::complete_communication_ready() noexcept
{
    const bool controller_ready =
        !options_.wait_for_controller_ready || is_controller_ready(peer_status(*options_.wait_for_controller_ready));
    bool completed = false;
    {
        const std::lock_guard lock(communication_ready_mutex_);
        if (communication_ready_state_ != CommunicationReady::Open)
        {
            return false;
        }
        completed = true;
        if (!controller_ready)
        {
            communication_ready_state_ = CommunicationReady::CallerCompleted;
        }
        else
        {
            communication_ready_state_ = CommunicationReady::Completed;
            try
            {
                lifecycle_->CompleteCommunicationReadyHandlerAsync(); // queues the transition on the SIL Kit thread
            }
            catch (const std::exception&)
            {
                // Only queues a task; nothing to recover if even that fails.
            }
        }
    }
    if (completed && options_.wait_for_controller_ready)
    {
        wake_waiters();
    }
    return completed;
}

bool ParticipantRuntime::try_complete_communication_ready(bool force) noexcept
{
    const std::lock_guard lock(communication_ready_mutex_);
    if (communication_ready_state_ == CommunicationReady::Completed)
    {
        return true;
    }
    const bool ready = force ? (communication_ready_state_ == CommunicationReady::Open
                                || communication_ready_state_ == CommunicationReady::CallerCompleted)
                             : (communication_ready_state_ == CommunicationReady::CallerCompleted);
    if (!ready)
    {
        return false;
    }
    if (force && is_terminal_or_stopping(lifecycle_->State()))
    {
        return false;
    }
    communication_ready_state_ = CommunicationReady::Completed;
    try
    {
        lifecycle_->CompleteCommunicationReadyHandlerAsync(); // queues the transition on the SIL Kit thread
    }
    catch (const std::exception&)
    {
        // Only queues a task; nothing to recover if even that fails.
    }
    return true;
}

void ParticipantRuntime::cancel_controller_hold() noexcept
{
    {
        const std::lock_guard gate(step_gate_);
        steps_disabled_.store(true, std::memory_order_release);
    }
    static_cast<void>(claim_stop_reason("start cancelled before controller ready", /*reject_if_failed=*/false));
    stop_cv_.notify_all();
    notify_stop_observer();
    if (!has_failed() && !failed_before_start_.load(std::memory_order_acquire))
    {
        static_cast<void>(try_complete_communication_ready(/*force=*/true));
    }
}

void ParticipantRuntime::set_peer_status_observer(std::function<void(const std::string&, const PeerStatus&)> observer)
{
    if (started())
    {
        throw std::logic_error("ParticipantRuntime::set_peer_status_observer() must be called before start()");
    }
    // The SIL Kit thread may deliver a status (on_status()) already.
    const std::lock_guard lock(peer_observer_mutex_);
    peer_observer_ = std::move(observer);
}

void ParticipantRuntime::start(std::chrono::milliseconds timeout, const std::function<std::string()>& give_up)
{
    if (started())
    {
        throw std::logic_error("ParticipantRuntime::start() called twice");
    }
    if (time_sync_ && !step_handler_)
    {
        throw std::logic_error("ParticipantRuntime with virtual_time needs set_step_handler() before start()");
    }
    // Set first: the first step (and a request_stop() from it) can run before StartLifecycle()
    // returns.
    lifecycle_started_.store(true, std::memory_order_release);
    lifecycle_done_ = lifecycle_->StartLifecycle().share();
    // SIL Kit takes a reported error from StartLifecycle() on. report_failure() gives it one from
    // here or from the head of the CommunicationReady handler on, whichever comes first.
    // control_mutex_ is not held across StartLifecycle(): that registers status handlers under SIL
    // Kit's handler lock, which the SIL Kit thread holds while it calls on_status(), which takes
    // control_mutex_.
    start_probe(detail::StartProbePoint::AfterStartLifecycle);
    open_error_reporting();
    if (options_.wait_for_controller_ready && !is_controller_ready(peer_status(*options_.wait_for_controller_ready)))
    {
        // Catch a controller ReadyToRun/Running status missed during AddParticipantStatusHandler()
        // registration (SIL Kit v5.0.8 race; see resync_peers()).
        resync_peers();
    }

    const auto deadline = timeout == kNoStartLimit ? std::chrono::steady_clock::time_point::max()
                                                   : std::chrono::steady_clock::now() + timeout;
    while (true)
    {
        // Capture generations before reading flags and state so a concurrent transition on the
        // SIL Kit thread cannot be missed between checking and waiting on peers_cv_.
        std::uint64_t peerGen = 0;
        std::uint64_t wakeGen = 0;
        {
            const std::lock_guard lock(peers_mutex_);
            peerGen = peer_generation_;
            wakeGen = wake_generation_;
        }
        if (options_.wait_for_controller_ready && is_controller_ready(peer_status(*options_.wait_for_controller_ready)))
        {
            // Owner-thread completion: completes once regardless of whether CommunicationReady or
            // Controller ReadyToRun/Running arrived first.
            static_cast<void>(try_complete_communication_ready(/*force=*/false));
        }
        // A short simulation can pass through Running between two polls (to Stopping or on to
        // Shutdown); a step handler call (virtual time) or the starting handler (otherwise)
        // proves that it got there. The starting handler runs in ReadyToRun, and SIL Kit sets
        // Running only after it returned: until then, state() would still say ReadyToRun.
        //
        // The order of the reads matters: the flags first, the state after them. SIL Kit sets
        // ReadyToRun before it calls the starting handler and never goes back from there, so a
        // state read after the flag was seen set is ReadyToRun or a later one, and "not
        // ReadyToRun" then means Running or beyond. With the state read first, the SIL Kit thread
        // could set ReadyToRun and the flag between the two reads, and start() would return on
        // an older state while state() says ReadyToRun.
        const bool runningEntered = running_entered_.load(std::memory_order_acquire);
        const bool stepEntered = step_entered_.load(std::memory_order_acquire);
        const bool startingEntered = starting_entered_.load(std::memory_order_acquire);
        start_probe(detail::StartProbePoint::BetweenFlagsAndState);
        const auto current = lifecycle_->State();
        if (failed_before_start_.load(std::memory_order_acquire))
        {
            // SIL Kit put this participant into Error before it ran (on_status()). With a SIL Kit
            // that lacks patches/sil-kit/0006 (the consumer's own SilKit::SilKit), the state may
            // say something else by now: a step of the start that was under way when the error
            // came (the wait for the other participants' replies, for the subscriptions) sets the
            // next state when it completes, whatever the state is then, and the lifecycle goes on
            // from there, to Running if the simulation starts, or it stays where the simulation
            // has passed already. Either way this participant failed: it must not take part, and
            // must not keep the others waiting for it. The patched SIL Kit stays in Error, and
            // this is the same as the check of the state below.
            throw std::runtime_error("SIL Kit lifecycle of '" + options_.participant_name + "' failed to start, state: " +
                                     orch::to_string(orch::ParticipantState::Error) +
                                     (current == orch::ParticipantState::Error
                                          ? std::string()
                                          : " (the state is " + orch::to_string(current) + " now)"));
        }
        if (current == orch::ParticipantState::Running || runningEntered || stepEntered
            || (startingEntered && current != orch::ParticipantState::ReadyToRun))
        {
            deliver_stop(false); // a stop requested before Running
            return;
        }
        if (is_terminal_or_stopping(current))
        {
            // The other side of the same order: the lifecycle can have gone through Running and
            // on to this state after the flags were read (or been aborted right after Running,
            // before any step ran). They never go back, so they say now whether it did: that is a
            // start that succeeded, not one that failed.
            if (running_entered_.load(std::memory_order_acquire) || step_entered_.load(std::memory_order_acquire)
                || starting_entered_.load(std::memory_order_acquire))
            {
                deliver_stop(false);
                return;
            }
            throw std::runtime_error("SIL Kit lifecycle of '" + options_.participant_name
                                     + "' failed to start, state: " + orch::to_string(current));
        }
        if (give_up)
        {
            // give_up() looks at the simulation after the looks above, and the simulation goes on
            // meanwhile: a short one can have begun and ended, and a participant that is stopping
            // then looks to the caller like one that left before the start. The flags say whether
            // this one began: if so, the next round decides (it returns, or waits for Running
            // while the starting handler is still there), and "give up" is not taken.
            if (std::string why = give_up();
                !why.empty() && !running_entered_.load(std::memory_order_acquire)
                && !step_entered_.load(std::memory_order_acquire)
                && !starting_entered_.load(std::memory_order_acquire))
            {
                if (options_.wait_for_controller_ready)
                {
                    cancel_controller_hold();
                }
                throw std::runtime_error("SIL Kit lifecycle of '" + options_.participant_name +
                                         "': the start was given up, state: " + orch::to_string(current) + ": " + why);
            }
        }
        const auto now = std::chrono::steady_clock::now();
        if (now >= deadline)
        {
            if (options_.wait_for_controller_ready)
            {
                cancel_controller_hold();
            }
            throw StartTimeoutError("SIL Kit lifecycle of '" + options_.participant_name
                                     + "' did not reach Running within " + std::to_string(timeout.count())
                                     + " ms, state: " + orch::to_string(current));
        }
        // Wake immediately on own lifecycle transitions; bound the slice only while give_up needs
        // periodic rechecks or while SIL Kit's starting handler is running in ReadyToRun. Otherwise
        // a coarse 1 s cap: kNoStartLimit makes `deadline` time_point::max(), which a libstdc++
        // without pthread_cond_clockwait (MinGW) converts to system_clock and could overflow.
        const auto waitUntil = (give_up || (startingEntered && current == orch::ParticipantState::ReadyToRun))
                                   ? std::min(deadline, now + std::chrono::milliseconds(5))
                                   : std::min(deadline, now + std::chrono::seconds(1));
        {
            std::unique_lock lock(peers_mutex_);
            peers_cv_.wait_until(lock, waitUntil, [&] {
                return peer_generation_ != peerGen || wake_generation_ != wakeGen;
            });
        }
    }
}

void ParticipantRuntime::stop(std::string_view reason) noexcept
{
    if (std::exchange(stopped_, true))
    {
        return;
    }
    // Whatever happens below, the step handler and the CommunicationReady handlers must not run
    // once stop() returns: callers destroy what they use. A handler that is running is waited
    // for (a long tick() delays stop() accordingly).
    struct DisableSteps
    {
        ParticipantRuntime& self;
        ~DisableSteps()
        {
            {
                const std::lock_guard gate(self.step_gate_);
                self.steps_disabled_.store(true, std::memory_order_release);
            }
            // Waits for a StepHold that is deciding, and keeps later ones from running.
            {
                const std::lock_guard hold(self.hold_mutex_);
                self.hold_disabled_ = true;
            }
            // Last, when the wait for the shutdown is over: a lifecycle that gets to
            // CommunicationReady while stop() waits (a required participant that came late) still
            // has its controllers started and its start window opened, and goes on to where the
            // stop reaches it. Only after stop() can it come too late: after a start that timed
            // out, SIL Kit takes no stop and the lifecycle lives until the participant is
            // destroyed.
            const std::lock_guard ready(self.communication_ready_gate_);
            self.communication_ready_disabled_ = true;
        }
    } disableSteps{*this};
    if (!lifecycle_done_)
    {
        return;
    }
    static_cast<void>(claim_stop_reason(reason, /*reject_if_failed=*/false));
    stop_cv_.notify_all();
    notify_stop_observer();
    {
        // A step that is failing now reports its error before the stop goes out (see
        // deliver_stop()). The caller may have seen the failure before the step handler
        // returned: Peer::failed() looks at the Host, which fails inside the handler. No
        // handler starts afterwards, so no failure can begin after this point either: without
        // that, a step that started right after the gate was let go and failed would report
        // its error behind the Stop() that deliver_stop() queued from Running.
        const std::lock_guard gate(step_gate_);
        steps_disabled_.store(true, std::memory_order_release);
    }
    // One deadline for the Error (deliver_stop()) and the Shutdown below.
    const auto deadline = std::chrono::steady_clock::now() + options_.shutdown_timeout;
    deliver_stop(true, deadline); // this participant ends now: no waiting for a first step
    // Before Running (and with no failure pending), SIL Kit ignores Stop(), so deliver_stop()
    // sent nothing and waiting out shutdown_timeout would only stall until the participant is
    // destroyed. When an asynchronous CommunicationReady handler is registered (a controller's
    // start window), wait briefly while lifecycle/peer activity continues so an in-flight start
    // can open and complete the window, reach Running, and shut down peers cleanly; break early
    // once the lifecycle goes idle before Running.
    const auto pre_running_without_stop = [this] {
        return !stop_delivered_.load(std::memory_order_acquire) && !has_failed()
               && !failed_before_start_.load(std::memory_order_acquire);
    };
    bool controller_hold_completing = false;
    if (options_.wait_for_controller_ready && pre_running_without_stop())
    {
        controller_hold_completing = try_complete_communication_ready(/*force=*/true);
    }
    if (pre_running_without_stop() && !communication_ready_ && !controller_hold_completing)
    {
        return;
    }
    const auto read_activity = [this] {
        const std::lock_guard lock(peers_mutex_);
        return std::pair{peer_generation_, wake_generation_};
    };
    // The lifecycle proceeds to Shutdown on its own after Stop(), in both modes and from Error.
    const auto done = *lifecycle_done_; // own copy: wait_until_finished() may use it meanwhile
    try
    {
        // SIL Kit sets the future at Shutdown, once the others have replied. After a start that
        // SIL Kit failed (failed_before_start_), it may never set it: a Stop() that comes while
        // the start still waits for the others' replies has its own wait for them dropped (SIL
        // Kit takes one such wait at a time), and the lifecycle stays in Shutdown. Shutdown then
        // ends the wait too. Otherwise only the future does: a normal stop still waits for the
        // replies, which make sure the others got this participant's last messages.
        constexpr auto kIdlePreRunningLimit = std::chrono::milliseconds(500);
        auto lastActivityGen = read_activity();
        auto lastActivityAt = std::chrono::steady_clock::now();
        while (!final_state())
        {
            const auto now = std::chrono::steady_clock::now();
            if (done.wait_until(std::min(deadline, now + std::chrono::milliseconds(5))) == std::future_status::ready)
            {
                set_final_state(done.get());
            }
            else if (failed_before_start_.load(std::memory_order_acquire)
                     && lifecycle_->State() == orch::ParticipantState::Shutdown)
            {
                set_final_state(orch::ParticipantState::Shutdown); // the value the future has at Shutdown
            }
            else if (std::chrono::steady_clock::now() >= deadline)
            {
                break;
            }
            else if (pre_running_without_stop())
            {
                const auto gen = read_activity();
                if (gen != lastActivityGen)
                {
                    lastActivityGen = gen;
                    lastActivityAt = std::chrono::steady_clock::now();
                }
                else if (std::chrono::steady_clock::now() - lastActivityAt >= kIdlePreRunningLimit)
                {
                    break;
                }
            }
        }
    }
    catch (const std::exception&)
    {
        // The lifecycle ended by an error or abort.
        // Shutdown is best effort: the participant is destroyed (and disconnected) afterwards.
        set_final_state(lifecycle_->State());
    }
}

std::optional<orch::ParticipantState> ParticipantRuntime::final_state() const
{
    const std::lock_guard lock(final_mutex_);
    return final_state_;
}

void ParticipantRuntime::set_final_state(orch::ParticipantState state)
{
    const std::lock_guard lock(final_mutex_);
    if (!final_state_)
    {
        final_state_ = state;
    }
}

bool ParticipantRuntime::claim_stop_reason(std::string_view reason, bool reject_if_failed,
                                           std::atomic<std::int64_t>* wall_stop_ns,
                                           std::int64_t stop_wall_ns) noexcept
{
    const std::lock_guard lock(control_mutex_);
    if (stop_requested_ || (reject_if_failed && failed_))
    {
        return false;
    }
    if (wall_stop_ns != nullptr)
    {
        auto pending = kStopAtPending;
        if (!wall_stop_ns->compare_exchange_strong(pending, stop_wall_ns))
        {
            return false; // an accepted Stop won before the watcher could deliver it
        }
    }
    stop_requested_ = true;
    try
    {
        stop_reason_ = reason;
    }
    catch (const std::exception&)
    {
        // The reason is informative; an empty one is fine.
    }
    return true;
}

bool ParticipantRuntime::request_scheduled_stop(std::string_view reason, std::atomic<std::int64_t>& wall_stop_ns,
                                                std::int64_t stop_wall_ns) noexcept
{
    if (lifecycle_->State() != orch::ParticipantState::Running)
    {
        return false;
    }
    if (!claim_stop_reason(reason, /*reject_if_failed=*/true, &wall_stop_ns, stop_wall_ns))
    {
        return false;
    }
    stop_cv_.notify_all(); // ends a pacing wait early
    wake_waiters();
    notify_stop_observer();
    deliver_stop(false);
    return true;
}

void ParticipantRuntime::mark_aborted() noexcept
{
    // Suppress competing Stop() delivery before publishing stop_requested_ so no concurrent
    // on_step() / deliver_stop() can send lifecycle_->Stop() ahead of AbortSimulation().
    stop_delivered_.store(true, std::memory_order_release);
    static_cast<void>(claim_stop_reason("SimulationController aborted", /*reject_if_failed=*/false));
    stop_cv_.notify_all();
    wake_waiters();
}

bool ParticipantRuntime::try_claim_stop(std::string_view reason) noexcept
{
    if (!started() || has_finished(PeerStatus{lifecycle_->State()}))
    {
        return false;
    }
    if (!claim_stop_reason(reason, /*reject_if_failed=*/true))
    {
        return false;
    }
    stop_cv_.notify_all();
    wake_waiters();
    return true;
}

void ParticipantRuntime::request_stop(std::string_view reason) noexcept
{
    static_cast<void>(claim_stop_reason(reason, /*reject_if_failed=*/false));
    stop_cv_.notify_all(); // ends a pacing wait early
    wake_waiters();
    notify_stop_observer();
    deliver_stop(false);
}

void ParticipantRuntime::deliver_stop(bool now, std::chrono::steady_clock::time_point deadline) noexcept
{
    if (stop_delivered_.load(std::memory_order_acquire) || !stop_requested())
    {
        return;
    }
    // lifecycle_done_ may still be being assigned by start() on another thread.
    if (!started())
    {
        return;
    }
    try
    {
        const auto is_running_or_paused = [](orch::ParticipantState s) {
            return s == orch::ParticipantState::Running || s == orch::ParticipantState::Paused;
        };
        auto state = lifecycle_->State();
        // A participant that failed (its step handler, or report_failure()) leaves through
        // Error. ReportError() and Stop() are both carried out later on the SIL Kit thread; a
        // Stop() taken there while still Running would be an ordinary stop (in Coordinated
        // mode, of the whole simulation), and nobody would see the failure. So no Stop() from
        // Running after a failure: a request waits for the Error (on_status() delivers it),
        // stop() waits here until `deadline`. Nor while a step handler runs, which may be
        // failing (the caller may have seen it fail): a request then goes out when the handler
        // has returned (on_step()); stop() waited for the handler already.
        //
        // The failure flag is set and ReportError() queued under one lock, so the error is
        // queued before any Stop() that this function could queue after seeing the flag. The
        // two branches under has_failed() are what makes the result independent of the order
        // in which SIL Kit carries out queued calls: asio does not promise the order of
        // post(), and it was not confirmed for Windows. Where queued calls run in order (seen
        // on Linux), removing the branches changes nothing that a test can observe.
        if (!now && is_running_or_paused(state) && handler_running_.load(std::memory_order_acquire))
        {
            return;
        }
        if (is_running_or_paused(state) && has_failed())
        {
            if (!now)
            {
                return;
            }
            while (is_running_or_paused(state))
            {
                std::uint64_t peerGen = 0;
                std::uint64_t wakeGen = 0;
                {
                    const std::lock_guard lock(peers_mutex_);
                    peerGen = peer_generation_;
                    wakeGen = wake_generation_;
                }
                state = lifecycle_->State();
                if (!is_running_or_paused(state) || std::chrono::steady_clock::now() >= deadline)
                {
                    break;
                }
                std::unique_lock lock(peers_mutex_);
                peers_cv_.wait_until(lock, deadline, [&] {
                    return peer_generation_ != peerGen || wake_generation_ != wakeGen;
                });
                lock.unlock();
                state = lifecycle_->State();
            }
        }
        const bool running = is_running_or_paused(state);
        // With virtual time, a request waits for the first step: a participant can be Running
        // while others (the system controller among them) are not there yet, and a stop then
        // can leave those stuck before Running; the first step needs every synchronised
        // participant to have started its time. stop() does not wait.
        if (running && !now && time_sync_ && !step_entered_.load(std::memory_order_acquire))
        {
            return;
        }
        // Error is included: SIL Kit keeps a participant in Error until it is stopped or
        // aborted, and Stop() takes it from Error to Shutdown.
        if (running || state == orch::ParticipantState::Error)
        {
            if (stop_delivered_.exchange(true, std::memory_order_acq_rel))
            {
                return;
            }
            std::string reason;
            {
                const std::lock_guard lock(control_mutex_);
                reason = stop_reason_;
            }
            lifecycle_->Stop(std::move(reason));
        }
        else if (is_terminal_or_stopping(state))
        {
            stop_delivered_.store(true, std::memory_order_release); // it ends anyway
        }
        // Before Running, SIL Kit ignores Stop() (with a warning): the request is kept and
        // delivered once Running is reached (by start(), or by on_status() when start() does not
        // wait any more) or, with virtual time, by the first step.
    }
    catch (const std::exception&)
    {
        // Stop() may throw if the state machine cannot stop from its current state; the
        // caller then waits or destroys the participant, which disconnects it.
    }
}

std::optional<orch::ParticipantState> ParticipantRuntime::wait_until_finished(std::chrono::milliseconds timeout)
{
    if (auto state = final_state())
    {
        return state;
    }
    if (!lifecycle_done_)
    {
        return std::nullopt;
    }
    const auto done = *lifecycle_done_; // own copy: stop() may use it meanwhile
    try
    {
        // The future completes at Shutdown. A participant in Error stays there until someone
        // stops or aborts it, so Error also counts as finished (stop() then shuts it down).
        constexpr auto kPoll = std::chrono::milliseconds(20);
        const auto deadline = std::chrono::steady_clock::now() + timeout;
        // wait_for() returns at once for a non-positive duration.
        while (done.wait_for(std::min<std::chrono::steady_clock::duration>(
                   kPoll, deadline - std::chrono::steady_clock::now()))
               != std::future_status::ready)
        {
            if (lifecycle_->State() == orch::ParticipantState::Error)
            {
                return orch::ParticipantState::Error;
            }
            if (std::chrono::steady_clock::now() >= deadline)
            {
                return std::nullopt;
            }
        }
        set_final_state(done.get());
    }
    catch (const std::exception&)
    {
        // The lifecycle ended by an error or abort.
        set_final_state(lifecycle_->State());
    }
    return final_state();
}

std::optional<orch::ParticipantState> ParticipantRuntime::wait_until_finished(
    std::chrono::milliseconds timeout, const std::function<bool()>& should_wake)
{
    if (!should_wake)
    {
        return wait_until_finished(timeout);
    }
    if (auto state = final_state())
    {
        return state;
    }
    if (!lifecycle_done_)
    {
        return std::nullopt;
    }
    const auto done = *lifecycle_done_; // own copy: stop() may use it meanwhile
    const auto deadline = std::chrono::steady_clock::now() + timeout;
    try
    {
        while (true)
        {
            std::uint64_t peer_gen = 0;
            std::uint64_t wake_gen = 0;
            {
                const std::lock_guard lock(peers_mutex_);
                peer_gen = peer_generation_;
                wake_gen = wake_generation_;
            }
            if (done.wait_for(std::chrono::milliseconds(0)) == std::future_status::ready)
            {
                set_final_state(done.get());
                return final_state();
            }
            const auto current = lifecycle_->State();
            if (current == orch::ParticipantState::Error)
            {
                return orch::ParticipantState::Error;
            }
            if (should_wake())
            {
                return std::nullopt;
            }
            const auto now = std::chrono::steady_clock::now();
            if (now >= deadline)
            {
                return std::nullopt;
            }
            // Once the lifecycle is already stopping or shut down, wait directly on the future
            // for its completion instead of sleeping on peers_cv_.
            if (is_terminal_or_stopping(current))
            {
                constexpr auto kPoll = std::chrono::milliseconds(20);
                if (done.wait_for(std::min<std::chrono::steady_clock::duration>(kPoll, deadline - now))
                    == std::future_status::ready)
                {
                    set_final_state(done.get());
                    return final_state();
                }
                continue;
            }
            std::unique_lock lock(peers_mutex_);
            peers_cv_.wait_until(lock, deadline, [&] {
                return peer_generation_ != peer_gen || wake_generation_ != wake_gen;
            });
        }
    }
    catch (const std::exception&)
    {
        set_final_state(lifecycle_->State());
    }
    return final_state();
}

void ParticipantRuntime::wake_waiters() noexcept
{
    {
        const std::lock_guard lock(peers_mutex_);
        ++wake_generation_;
    }
    peers_cv_.notify_all();
}

bool ParticipantRuntime::stop_requested() const
{
    const std::lock_guard lock(control_mutex_);
    return stop_requested_;
}

std::string ParticipantRuntime::step_error() const
{
    const std::lock_guard lock(control_mutex_);
    return step_error_;
}

bool ParticipantRuntime::has_failed() const
{
    const std::lock_guard lock(control_mutex_);
    return failed_;
}

void ParticipantRuntime::open_error_reporting() noexcept
{
    try
    {
        const std::lock_guard lock(control_mutex_);
        error_reportable_ = true;
        if (early_failure_ && !failed_)
        {
            // Something failed while start() was in StartLifecycle(): report it now. As in
            // report_failure(): ReportError() only queues a call, and the flag is set after it.
            lifecycle_->ReportError(*early_failure_);
            failed_ = true;
        }
        early_failure_.reset(); // reported, or a failed step was reported before it (only the first is)
    }
    catch (const std::exception&)
    {
        // As in report_failure().
    }
}

void ParticipantRuntime::report_failure(std::string_view reason) noexcept
{
    try
    {
        std::string text(reason);
        // The flag and the queued error together (deliver_stop()): whoever sees the flag can
        // count on the Error to come. ReportError() only queues a call for the SIL Kit thread
        // (Participant::ExecuteDeferred() is asio::post()), so nothing runs under the lock.
        const std::lock_guard lock(control_mutex_);
        if (!error_reportable_)
        {
            // SIL Kit ignores an error before StartLifecycle(); so does the stop logic. One that
            // comes while start() is in StartLifecycle() is kept for open_error_reporting().
            if (lifecycle_started_.load(std::memory_order_acquire) && !early_failure_)
            {
                early_failure_ = std::move(text);
            }
            return;
        }
        if (failed_)
        {
            return; // only the first failure is reported
        }
        lifecycle_->ReportError(std::move(text));
        failed_ = true;
    }
    catch (const std::exception&)
    {
        // Already in a state that cannot report errors; the simulation is ending anyway.
    }
}

void ParticipantRuntime::run_async_step(std::chrono::nanoseconds now, std::chrono::nanoseconds duration)
{
    CompleteSimulationStepOnExit complete{time_sync_};
    complete.enabled = on_step(now, duration);
}

void ParticipantRuntime::arm_initial_start_sync_step()
{
    constexpr auto kSyncTime = std::chrono::nanoseconds(1);
    const auto logical_step = options_.virtual_time->step;
    time_sync_->SetSimulationStepHandlerAsync(
        [this, logical_step, handled = false](std::chrono::nanoseconds now,
                                              std::chrono::nanoseconds duration) mutable {
            constexpr auto kExpectedNow = std::chrono::nanoseconds(0);
            constexpr auto kExpectedDuration = std::chrono::nanoseconds(1);
            auto* const self = this;
            const auto step = logical_step;
            if (handled)
            {
                self->fail_unexpected_stop_sync_step(now, duration, kExpectedNow, kExpectedDuration,
                                                     /*unexpected_order=*/true);
                return;
            }
            handled = true;
            if (now != kExpectedNow || duration != kExpectedDuration)
            {
                self->fail_unexpected_stop_sync_step(now, duration, kExpectedNow, kExpectedDuration,
                                                     /*unexpected_order=*/false);
                return;
            }
            try
            {
                self->run_async_step(now, step);
            }
            catch (...)
            {
                // Never leak exceptions out of SIL Kit's I/O thread; do not read lambda captures
                // after run_async_step(), which may have replaced this handler.
            }
        },
        kSyncTime);
}

void ParticipantRuntime::arm_start_sync_step(SimTime stop_at, std::function<void(std::int64_t)> on_sync_step)
{
    constexpr auto kSyncTime = std::chrono::nanoseconds(1);
    const auto remaining = to_silkit_time(stop_at) - kSyncTime;
    time_sync_->SetSimulationStepHandlerAsync(
        [this, stop_at, remaining, on_sync_step = std::move(on_sync_step),
         handled = false](std::chrono::nanoseconds now, std::chrono::nanoseconds duration) mutable {
            constexpr auto kExpectedNow = std::chrono::nanoseconds(1);
            auto* const self = this;
            const auto target_stop_at = stop_at;
            const auto expected_duration = remaining;
            if (handled)
            {
                self->fail_unexpected_stop_sync_step(now, duration, kExpectedNow, expected_duration,
                                                     /*unexpected_order=*/true);
                return;
            }
            handled = true;
            if (now != kExpectedNow || duration != expected_duration)
            {
                self->fail_unexpected_stop_sync_step(now, duration, kExpectedNow, expected_duration,
                                                     /*unexpected_order=*/false);
                return;
            }
            // Move/copy all needed state onto the stack before on_start_sync_step() calls
            // arm_stop_sync_step() and destroys this lambda closure.
            auto callback = std::move(on_sync_step);
            self->on_start_sync_step(target_stop_at, std::move(callback));
        },
        remaining);
}

void ParticipantRuntime::on_start_sync_step(SimTime stop_at,
                                            std::function<void(std::int64_t)> on_sync_step) noexcept
{
    const CompleteSimulationStepOnExit complete{time_sync_};
    bool failed = false;
    {
        const std::lock_guard gate(step_gate_);
        if (steps_disabled_.load(std::memory_order_acquire) || !step_error_.empty()
            || failed_before_start_.load(std::memory_order_acquire) || has_failed() || stop_requested())
        {
            return;
        }
        try
        {
            arm_stop_sync_step(stop_at, std::move(on_sync_step));
        }
        catch (const std::exception& e)
        {
            failed = true;
            try
            {
                const std::string detail = *e.what() != '\0' ? e.what() : "exception without message";
                fail_step("failed to arm stop-sync step at t=1 ns: " + detail);
            }
            catch (...)
            {
                report_failure("failed to arm stop-sync step at t=1 ns");
            }
            if (!stop_delivered_.load(std::memory_order_acquire))
            {
                deliver_stop(false);
            }
        }
        catch (...)
        {
            failed = true;
            try
            {
                fail_step("failed to arm stop-sync step at t=1 ns: unknown exception");
            }
            catch (...)
            {
                report_failure("failed to arm stop-sync step at t=1 ns");
            }
            if (!stop_delivered_.load(std::memory_order_acquire))
            {
                deliver_stop(false);
            }
        }
    }
    if (failed)
    {
        wake_waiters();
    }
}

void ParticipantRuntime::arm_stop_sync_step(SimTime stop_at, std::function<void(std::int64_t)> on_sync_step)
{
    const auto stop_ns = to_silkit_time(stop_at);
    const auto sync_ns = stop_ns + std::chrono::nanoseconds(1);
    const auto logical_step = options_.virtual_time->step;
    time_sync_->SetSimulationStepHandlerAsync(
        [this, stop_ns, sync_ns, logical_step, on_sync_step = std::move(on_sync_step),
         t_wall_ns = std::int64_t{-1}](std::chrono::nanoseconds now, std::chrono::nanoseconds duration) mutable {
            constexpr auto kSyncStep = std::chrono::nanoseconds(1);
            if (t_wall_ns == -1)
            {
                if (now == stop_ns && duration == kSyncStep)
                {
                    t_wall_ns = std::chrono::duration_cast<std::chrono::nanoseconds>(
                                    std::chrono::steady_clock::now().time_since_epoch())
                                    .count();
                    try
                    {
                        run_async_step(now, logical_step);
                    }
                    catch (...)
                    {
                        // Never leak exceptions out of SIL Kit's I/O thread.
                    }
                    return;
                }
                fail_unexpected_stop_sync_step(now, duration, stop_ns, kSyncStep, /*unexpected_order=*/false);
                return;
            }
            if (t_wall_ns >= 0)
            {
                if (now == sync_ns && duration == kSyncStep)
                {
                    const std::int64_t wall = std::exchange(t_wall_ns, -2);
                    on_stop_sync_step(wall, on_sync_step);
                    start_probe(detail::StartProbePoint::AfterStopSync);
                    return;
                }
                t_wall_ns = -2;
                fail_unexpected_stop_sync_step(now, duration, sync_ns, kSyncStep, /*unexpected_order=*/false);
                return;
            }
            fail_unexpected_stop_sync_step(now, duration, sync_ns, kSyncStep, /*unexpected_order=*/true);
        },
        std::chrono::nanoseconds(1));
}

void ParticipantRuntime::on_stop_sync_step(std::int64_t stop_wall_ns,
                                           const std::function<void(std::int64_t)>& callback) noexcept
{
    const std::lock_guard gate(step_gate_);
    if (steps_disabled_.load(std::memory_order_acquire) || !step_error_.empty()
        || failed_before_start_.load(std::memory_order_acquire) || has_failed() || stop_requested())
    {
        return;
    }
    if (callback)
    {
        try
        {
            callback(stop_wall_ns);
        }
        catch (...)
        {
            // A stop-sync callback must not throw out of SIL Kit's I/O thread.
        }
    }
}

void ParticipantRuntime::fail_unexpected_stop_sync_step(std::chrono::nanoseconds raw_now,
                                                        std::chrono::nanoseconds raw_duration,
                                                        std::chrono::nanoseconds expected_now,
                                                        std::chrono::nanoseconds expected_duration,
                                                        bool unexpected_order) noexcept
{
    const CompleteSimulationStepOnExit complete{time_sync_};
    bool failed = false;
    {
        const std::lock_guard gate(step_gate_);
        if (steps_disabled_.load(std::memory_order_acquire) || !step_error_.empty()
            || failed_before_start_.load(std::memory_order_acquire) || has_failed() || stop_requested())
        {
            return;
        }
        failed = true;
        try
        {
            std::string message;
            if (unexpected_order)
            {
                message = "SIL Kit delivered an unexpected step at t=" + std::to_string(raw_now.count())
                          + " ns (duration " + std::to_string(raw_duration.count()) + " ns) after stop-sync step";
            }
            else
            {
                message = "SIL Kit delivered an unexpected stop-sync step at t=" + std::to_string(raw_now.count())
                          + " ns (duration " + std::to_string(raw_duration.count()) + " ns), expected t="
                          + std::to_string(expected_now.count()) + " ns (duration "
                          + std::to_string(expected_duration.count()) + " ns)";
            }
            fail_step(std::move(message));
        }
        catch (...)
        {
            report_failure("SIL Kit delivered an unexpected stop-sync step");
        }
        if (!stop_delivered_.load(std::memory_order_acquire))
        {
            deliver_stop(false);
        }
    }
    if (failed)
    {
        wake_waiters();
    }
}

bool ParticipantRuntime::on_step(std::chrono::nanoseconds now, std::chrono::nanoseconds duration)
{
    const auto wallStart = pacer_ ? std::chrono::steady_clock::now() : std::chrono::steady_clock::time_point{};
    const SimTime time = from_silkit_time(now);
    // The profiling trace (docs/internals/trace.md): the whole step on SIL Kit's thread, to the
    // hold's decision; its argument says whether the step was held.
    trace::Span traceStep("step", now.count());
    trace::set_thread_name("silkit");
    now_ns_.store(now.count(), std::memory_order_release);
    if (!step_entered_.load(std::memory_order_relaxed))
    {
        if (options_.wait_for_controller_ready && now != std::chrono::nanoseconds::zero())
        {
            const std::lock_guard gate(step_gate_);
            if (!steps_disabled_.load(std::memory_order_acquire) && step_error_.empty()
                && !failed_before_start_.load(std::memory_order_acquire))
            {
                fail_step("SIL Kit started autonomous batch participant '" + options_.participant_name
                          + "' at t=" + std::to_string(now.count()) + " ns, expected t=0 ns");
            }
        }
        step_entered_.store(true, std::memory_order_release);
        wake_waiters();
    }
    if (!stop_delivered_.load(std::memory_order_acquire))
    {
        deliver_stop(false); // a stop requested before Running: this step is the first chance
    }
    bool step_ok = true;
    bool wake_after_step = false;
    {
        const std::lock_guard gate(step_gate_);
        // Only this thread writes step_error_, so reading it here needs no lock.
        // A participant that failed before it began (start() throws) does not run its steps if
        // SIL Kit lets it go on meanwhile.
        if (steps_disabled_.load(std::memory_order_acquire) || !step_error_.empty()
            || failed_before_start_.load(std::memory_order_acquire))
        {
            return true;
        }
        if (const auto& end = options_.virtual_time->end; !end || time < *end)
        {
            struct Running
            {
                std::atomic<bool>& flag;
                explicit Running(std::atomic<bool>& f) : flag(f) { flag.store(true, std::memory_order_release); }
                ~Running() { flag.store(false, std::memory_order_release); }
                Running(const Running&) = delete;
                Running& operator=(const Running&) = delete;
            };
            bool ok = false;
            if (std::string cut = detail::step_width_error(duration, options_.virtual_time->step, time); !cut.empty())
            {
                // Everything above assumes the fixed step that was asked for (the grid of the
                // steps, TickScheduler, the time gate).
                fail_step(std::move(cut));
            }
            else
            {
                const Running running(handler_running_);
                const trace::Span traceHandler("step.handler", now.count());
                ok = run_step_handler(time, duration);
            }
            if (!stop_delivered_.load(std::memory_order_acquire))
            {
                deliver_stop(false); // a request made while the handler ran (deliver_stop())
            }
            if (!ok)
            {
                step_ok = false;
                wake_after_step = true;
            }
            else
            {
                wake_after_step = (steps_completed_.fetch_add(1, std::memory_order_acq_rel) == 0);
            }
        }
    }
    if (wake_after_step)
    {
        wake_waiters();
    }
    if (!step_ok)
    {
        return true;
    }
    if (pacer_)
    {
        pace_until(pacer_->step_deadline(time, duration, wallStart));
    }
    if (!step_hold_ || stop_requested())
    {
        return true;
    }
    // held_ is set before the hold decides, under hold_mutex_: a release_step() that the hold
    // triggers on another thread waits for the decision and then finds the step held.
    const std::lock_guard lock(hold_mutex_);
    if (hold_disabled_)
    {
        return true;
    }
    held_ = true;
    bool hold = false;
    try
    {
        hold = step_hold_(time, duration);
    }
    catch (...)
    {
        hold = false; // a failing hold must not stall the simulation
    }
    held_ = hold;
    traceStep.set_arg(hold ? 1 : 0);
    return !hold;
}

void ParticipantRuntime::set_step_hold(StepHold hold)
{
    if (!time_sync_)
    {
        throw std::logic_error("ParticipantRuntime::set_step_hold() needs virtual_time");
    }
    if (started())
    {
        throw std::logic_error("ParticipantRuntime::set_step_hold() must be called before start()");
    }
    step_hold_ = std::move(hold);
}

void ParticipantRuntime::set_stop_observer(std::function<void()> observer)
{
    if (started())
    {
        throw std::logic_error("ParticipantRuntime::set_stop_observer() must be called before start()");
    }
    // The SIL Kit thread may deliver a status (on_status()) already.
    const std::lock_guard lock(stop_observer_mutex_);
    stop_observer_ = std::move(observer);
}

void ParticipantRuntime::notify_stop_observer() noexcept
{
    const std::lock_guard lock(stop_observer_mutex_);
    if (stop_observer_)
    {
        try
        {
            stop_observer_();
        }
        catch (...)
        {
            // An observer must not keep the stop from going on.
        }
    }
}

void ParticipantRuntime::release_step() noexcept
{
    const std::lock_guard lock(hold_mutex_);
    if (!std::exchange(held_, false))
    {
        return;
    }
    if (trace::enabled())
    {
        trace::instant("step.release", now_ns_.load(std::memory_order_acquire));
    }
    try
    {
        time_sync_->CompleteSimulationStep(); // queues the completion on the SIL Kit thread
    }
    catch (const std::exception&)
    {
        // Only queues a task; nothing to recover if even that fails.
    }
}

bool ParticipantRuntime::run_step_handler(SimTime now, SimDuration step)
{
    std::string error;
    try
    {
        step_handler_(now, step);
        return true;
    }
    catch (const std::exception& e)
    {
        error = *e.what() != '\0' ? e.what() : "exception without message";
    }
    catch (...)
    {
        error = "unknown exception";
    }
    fail_step("step handler at t=" + std::to_string(to_ns(now)) + " ns failed: " + error);
    return false;
}

void ParticipantRuntime::fail_step(std::string error)
{
    // The flag and the queued error under one lock, as in report_failure(). A step runs only
    // after StartLifecycle(), so SIL Kit takes the error.
    const std::lock_guard lock(control_mutex_);
    step_error_ = error;
    if (std::exchange(failed_, true))
    {
        return; // report_failure() reported a failure already
    }
    try
    {
        lifecycle_->ReportError(std::move(error));
    }
    catch (const std::exception&)
    {
        // Already in a state that cannot report errors; the simulation is ending anyway.
    }
}

void ParticipantRuntime::pace_until(std::chrono::steady_clock::time_point deadline)
{
    std::unique_lock lock(control_mutex_);
    stop_cv_.wait_until(lock, deadline, [this] { return stop_requested_; });
}

orch::ParticipantState ParticipantRuntime::state() const
{
    return lifecycle_->State();
}

PeerStatus ParticipantRuntime::peer_status(const std::string& participant_name) const
{
    const std::lock_guard lock(peers_mutex_);
    const auto it = peers_.find(participant_name);
    return it == peers_.end() ? PeerStatus{} : it->second.status;
}

std::optional<SimTime> ParticipantRuntime::peer_first_running(const std::string& participant_name) const
{
    const std::lock_guard lock(peers_mutex_);
    const auto it = peers_.find(participant_name);
    return it == peers_.end() ? std::nullopt : it->second.first_running;
}

bool ParticipantRuntime::is_peer_connected(const std::string& participant_name) const noexcept
{
    if (monitor_ == nullptr)
    {
        return false;
    }
    try
    {
        return monitor_->IsParticipantConnected(participant_name);
    }
    catch (const std::exception&)
    {
        return false;
    }
}

bool ParticipantRuntime::is_peer_disconnected_confirmed(const std::string& participant_name) const noexcept
{
    if (monitor_ == nullptr)
    {
        return false;
    }
    bool connected = true;
    try
    {
        connected = monitor_->IsParticipantConnected(participant_name);
        if (const auto* probe = g_monitor_connected_probe.load(std::memory_order_acquire))
        {
            connected = (*probe)(participant_name, connected);
        }
    }
    catch (...)
    {
        // Query failure leaves disconnect unconfirmed; never invert an exception into disconnected.
        return false;
    }
    if (connected)
    {
        return false;
    }
    return !is_running(peer_status(participant_name));
}

bool ParticipantRuntime::clear_disconnected_peer_status(const std::string& participant_name)
{
    if (participant_name.empty() || participant_name == options_.participant_name)
    {
        return false;
    }
    bool had_record = false;
    std::optional<orch::ParticipantState> old_state;
    std::chrono::system_clock::time_point old_enter_time{};
    {
        const std::lock_guard lock(peers_mutex_);
        const auto it = peers_.find(participant_name);
        if (it != peers_.end())
        {
            if (it->second.must_stay_running || (it->second.status.state && !has_finished(it->second.status)))
            {
                return false;
            }
            had_record = true;
            old_state = it->second.status.state;
            old_enter_time = it->second.enter_time;
        }
    }
    // Never invoke SIL Kit monitor queries while holding peers_mutex_.
    if (!is_peer_disconnected_confirmed(participant_name))
    {
        return false;
    }
    {
        const std::lock_guard lock(peers_mutex_);
        const auto it = peers_.find(participant_name);
        if (it == peers_.end())
        {
            return !had_record;
        }
        if (it->second.must_stay_running || (it->second.status.state && !has_finished(it->second.status)))
        {
            return false;
        }
        if (!had_record || it->second.status.state != old_state || it->second.enter_time != old_enter_time)
        {
            return false;
        }
        if (!it->second.status.state && it->second.enter_time == std::chrono::system_clock::time_point{})
        {
            return true;
        }
        it->second.status = PeerStatus{};
        it->second.first_running.reset();
        it->second.enter_time = {};
        ++peer_generation_;
    }
    peers_cv_.notify_all();
    return true;
}

void ParticipantRuntime::set_peer_must_stay_running(const std::string& participant_name, bool required)
{
    const std::lock_guard lock(peers_mutex_);
    peers_[participant_name].must_stay_running = required;
}

bool ParticipantRuntime::is_peer_must_stay_running(const std::string& participant_name) const
{
    const std::lock_guard lock(peers_mutex_);
    const auto it = peers_.find(participant_name);
    return it != peers_.end() && it->second.must_stay_running;
}

std::optional<std::string> ParticipantRuntime::first_finished_required_peer(
    const std::vector<std::string>& preferred_order) const
{
    const std::lock_guard lock(peers_mutex_);
    for (const auto& name : preferred_order)
    {
        const auto it = peers_.find(name);
        if (it != peers_.end() && it->second.must_stay_running && has_finished(it->second.status))
        {
            return name;
        }
    }
    for (const auto& [name, record] : peers_)
    {
        if (record.must_stay_running && has_finished(record.status))
        {
            return name;
        }
    }
    return std::nullopt;
}

PeerStopAcceptResult ParticipantRuntime::commit_individual_stop_acceptance(
    const std::string& target, const std::vector<std::string>& preferred_order,
    const std::function<bool()>& global_stop_pending)
{
    // Single commitment point under fixed lock order (control_mutex_, peers_mutex_): neither mutex
    // nests inside the other anywhere in ParticipantRuntime, and nothing inside this critical
    // section performs I/O, Hub access, SIL Kit calls, OS waits, logging, or user callbacks.
    const std::scoped_lock lock(control_mutex_, peers_mutex_);
    if (stop_requested_ || failed_)
    {
        return PeerStopAcceptResult{PeerStopAcceptStatus::ControllerNotRunning, {}};
    }
    if (const auto self_it = peers_.find(options_.participant_name);
        self_it != peers_.end() && self_it->second.status.state &&
        *self_it->second.status.state != orch::ParticipantState::Running)
    {
        return PeerStopAcceptResult{PeerStopAcceptStatus::ControllerNotRunning, {}};
    }
    const auto check_failed = [&](const std::string& name, const PeerRecord& record)
        -> std::optional<PeerStopAcceptResult> {
        if (!record.must_stay_running || !has_finished(record.status))
        {
            return std::nullopt;
        }
        if (name == target)
        {
            return PeerStopAcceptResult{PeerStopAcceptStatus::TargetAlreadyLeft, name};
        }
        return PeerStopAcceptResult{PeerStopAcceptStatus::OtherRequiredFailed, name};
    };
    for (const auto& name : preferred_order)
    {
        if (const auto it = peers_.find(name); it != peers_.end())
        {
            if (auto res = check_failed(name, it->second))
            {
                return *res;
            }
        }
    }
    for (const auto& [name, record] : peers_)
    {
        if (auto res = check_failed(name, record))
        {
            return *res;
        }
    }
    const auto target_it = peers_.find(target);
    if (target_it == peers_.end())
    {
        return PeerStopAcceptResult{PeerStopAcceptStatus::TargetNotRunning, {}};
    }
    // A finished target with a running obligation was caught by check_failed.
    // An optional or already released target can only reject this request.
    if (!is_running(target_it->second.status))
    {
        return PeerStopAcceptResult{PeerStopAcceptStatus::TargetNotRunning, {}};
    }
    // Read global stop sources last inside the commitment lock; if a global stop preceded this
    // point, lift zero obligations and reject. Once cleared below, never restore: a later global
    // stop hands over cleanly via HandedOver.
    if (global_stop_pending && global_stop_pending())
    {
        return PeerStopAcceptResult{PeerStopAcceptStatus::ControllerNotRunning, {}};
    }
    target_it->second.must_stay_running = false;
    return PeerStopAcceptResult{PeerStopAcceptStatus::Accepted, {}};
}

PeerStopAcceptResult ParticipantRuntime::accept_individual_stop(
    const std::string& target, const std::vector<std::string>& preferred_order,
    const std::function<bool()>& global_stop_pending)
{
    if (lifecycle_->State() != orch::ParticipantState::Running)
    {
        return PeerStopAcceptResult{PeerStopAcceptStatus::ControllerNotRunning, {}};
    }
    return commit_individual_stop_acceptance(target, preferred_order, global_stop_pending);
}

std::optional<PeerStopAcceptResult> ParticipantRuntime::accept_individual_stop_guarded(
    const std::string& target, const std::vector<std::string>& preferred_order,
    const std::function<void(const std::function<void()>& commit)>& with_gate,
    const std::function<bool()>& global_stop_pending)
{
    if (lifecycle_->State() != orch::ParticipantState::Running)
    {
        return PeerStopAcceptResult{PeerStopAcceptStatus::ControllerNotRunning, {}};
    }
    if (!with_gate)
    {
        return std::nullopt;
    }
    start_probe(detail::StartProbePoint::BeforeIndividualStopGate);
    std::optional<PeerStopAcceptResult> result;
    const std::function<void()> commit = [&] {
        if (!result)
        {
            result = commit_individual_stop_acceptance(target, preferred_order, global_stop_pending);
        }
    };
    with_gate(commit);
    return result;
}

PeerStopAcceptResult ParticipantRuntime::check_individual_stop_commit(
    const std::vector<std::string>& preferred_order, const std::function<bool()>& global_stop_pending) const
{
    if (lifecycle_->State() != orch::ParticipantState::Running)
    {
        return PeerStopAcceptResult{PeerStopAcceptStatus::ControllerNotRunning, {}};
    }
    const std::scoped_lock lock(control_mutex_, peers_mutex_);
    if (stop_requested_ || failed_)
    {
        return PeerStopAcceptResult{PeerStopAcceptStatus::ControllerNotRunning, {}};
    }
    if (const auto self_it = peers_.find(options_.participant_name);
        self_it != peers_.end() && self_it->second.status.state &&
        *self_it->second.status.state != orch::ParticipantState::Running)
    {
        return PeerStopAcceptResult{PeerStopAcceptStatus::ControllerNotRunning, {}};
    }
    for (const auto& name : preferred_order)
    {
        if (const auto it = peers_.find(name);
            it != peers_.end() && it->second.must_stay_running && has_finished(it->second.status))
        {
            return PeerStopAcceptResult{PeerStopAcceptStatus::OtherRequiredFailed, name};
        }
    }
    for (const auto& [name, record] : peers_)
    {
        if (record.must_stay_running && has_finished(record.status))
        {
            return PeerStopAcceptResult{PeerStopAcceptStatus::OtherRequiredFailed, name};
        }
    }
    // Read global stop sources last, matching accept_individual_stop().
    if (global_stop_pending && global_stop_pending())
    {
        return PeerStopAcceptResult{PeerStopAcceptStatus::ControllerNotRunning, {}};
    }
    return PeerStopAcceptResult{PeerStopAcceptStatus::Accepted, {}};
}

PeerStopAcceptResult ParticipantRuntime::commit_startup_peer_obligation(
    const std::string& target, bool must_stay_running, const std::vector<std::string>& preferred_order,
    const std::function<bool()>& global_stop_pending, bool check_lifecycle_state)
{
    if (check_lifecycle_state && lifecycle_->State() != orch::ParticipantState::Running)
    {
        return PeerStopAcceptResult{PeerStopAcceptStatus::ControllerNotRunning, {}};
    }
    const std::scoped_lock lock(control_mutex_, peers_mutex_);
    if (stop_requested_ || failed_)
    {
        return PeerStopAcceptResult{PeerStopAcceptStatus::ControllerNotRunning, {}};
    }
    if (const auto self_it = peers_.find(options_.participant_name);
        self_it != peers_.end() && self_it->second.status.state &&
        *self_it->second.status.state != orch::ParticipantState::Running)
    {
        return PeerStopAcceptResult{PeerStopAcceptStatus::ControllerNotRunning, {}};
    }
    const auto check_failed = [&](const std::string& name, const PeerRecord& record)
        -> std::optional<PeerStopAcceptResult> {
        if (!record.must_stay_running || !has_finished(record.status))
        {
            return std::nullopt;
        }
        if (name == target)
        {
            return PeerStopAcceptResult{PeerStopAcceptStatus::TargetAlreadyLeft, name};
        }
        return PeerStopAcceptResult{PeerStopAcceptStatus::OtherRequiredFailed, name};
    };
    for (const auto& name : preferred_order)
    {
        if (const auto it = peers_.find(name); it != peers_.end())
        {
            if (auto res = check_failed(name, it->second))
            {
                return *res;
            }
        }
    }
    for (const auto& [name, record] : peers_)
    {
        if (auto res = check_failed(name, record))
        {
            return *res;
        }
    }
    const auto target_it = peers_.find(target);
    if (target_it == peers_.end() || !is_running(target_it->second.status))
    {
        return PeerStopAcceptResult{PeerStopAcceptStatus::TargetNotRunning, {}};
    }
    if (global_stop_pending && global_stop_pending())
    {
        return PeerStopAcceptResult{PeerStopAcceptStatus::ControllerNotRunning, {}};
    }
    target_it->second.must_stay_running = must_stay_running;
    return PeerStopAcceptResult{PeerStopAcceptStatus::Accepted, {}};
}

std::optional<PeerStopAcceptResult> ParticipantRuntime::commit_startup_peer_obligation_guarded(
    const std::string& target, bool must_stay_running, const std::vector<std::string>& preferred_order,
    const std::function<void(const std::function<void()>& commit)>& with_gate,
    const std::function<bool()>& global_stop_pending)
{
    if (lifecycle_->State() != orch::ParticipantState::Running)
    {
        return PeerStopAcceptResult{PeerStopAcceptStatus::ControllerNotRunning, {}};
    }
    if (!with_gate)
    {
        return std::nullopt;
    }
    std::optional<PeerStopAcceptResult> result;
    const std::function<void()> commit = [&] {
        if (!result)
        {
            result = commit_startup_peer_obligation(target, must_stay_running, preferred_order, global_stop_pending,
                                                    /*check_lifecycle_state=*/false);
        }
    };
    with_gate(commit);
    return result;
}

std::vector<std::string> ParticipantRuntime::peer_names() const
{
    const std::lock_guard lock(peers_mutex_);
    std::vector<std::string> names;
    for (const auto& [name, record] : peers_)
    {
        if (record.status.state)
        {
            names.push_back(name);
        }
    }
    return names;
}

std::uint64_t ParticipantRuntime::peer_generation() const
{
    const std::lock_guard lock(peers_mutex_);
    return peer_generation_;
}

bool ParticipantRuntime::wait_for_peer_change(std::uint64_t generation,
                                              std::chrono::steady_clock::time_point deadline) const
{
    std::unique_lock lock(peers_mutex_);
    return peers_cv_.wait_until(lock, deadline, [this, generation] { return peer_generation_ != generation; });
}

bool ParticipantRuntime::wait_for_peer(const std::string& participant_name,
                                       const std::function<bool(const PeerStatus&)>& predicate,
                                       std::chrono::milliseconds timeout)
{
    constexpr auto kResyncInterval = std::chrono::milliseconds(200);
    const auto deadline = std::chrono::steady_clock::now() + timeout;
    while (true)
    {
        {
            std::unique_lock lock(peers_mutex_);
            const auto now = std::chrono::steady_clock::now();
            const auto until = std::min(deadline, now + kResyncInterval);
            const bool holds = peers_cv_.wait_until(lock, until, [&] {
                const auto it = peers_.find(participant_name);
                return predicate(it == peers_.end() ? PeerStatus{} : it->second.status);
            });
            if (holds)
            {
                return true;
            }
            if (now >= deadline)
            {
                return false;
            }
        }
        resync_peers(); // outside peers_mutex_: the replay calls on_status()
    }
}

void ParticipantRuntime::resync_peers()
{
    // AddParticipantStatusHandler() replays the current status of every connected participant to
    // the new handler synchronously, under SIL Kit's own lock.
    // One thread at a time: SIL Kit's C++ API keeps a system monitor's handlers in a table
    // without a lock, which adding and removing change. Not peers_mutex_: the replay calls
    // on_status(), which takes that.
    const std::lock_guard lock(resync_mutex_);
    const auto id =
        monitor_->AddParticipantStatusHandler([this](const orch::ParticipantStatus& status) { on_status(status, true); });
    monitor_->RemoveParticipantStatusHandler(id);
}

void ParticipantRuntime::on_status(const orch::ParticipantStatus& status, bool replayed)
{
    {
        const std::lock_guard lock(peers_mutex_);
        auto& record = peers_[status.participantName];
        // A replayed status may be older than one delivered meanwhile; keep the newer one. Live
        // statuses always apply: a "Connection Lost" Error is stamped with the local clock, which
        // must not be compared with a remote participant's clock.
        if (replayed && record.status.state && status.enterTime < record.enter_time)
        {
            return;
        }
        if (record.status.state != status.state)
        {
            ++peer_generation_;
        }
        record.status.state = status.state;
        if (status.state == orch::ParticipantState::Running && !record.first_running)
        {
            record.first_running = now();
        }
        record.enter_time = status.enterTime;
        if (!replayed && status.state == orch::ParticipantState::Shutdown &&
            status.participantName == options_.participant_name && started() && !shutdown_at_)
        {
            shutdown_at_ = std::chrono::steady_clock::now();
        }
    }
    peers_cv_.notify_all();
    {
        const std::lock_guard lock(peer_observer_mutex_);
        if (peer_observer_)
        {
            try
            {
                peer_observer_(status.participantName, PeerStatus{status.state});
            }
            catch (...)
            {
                // An observer must not disturb the status handling.
            }
        }
    }
    // This participant's own status comes here too: a stop requested after a step failure
    // waited for the Error (deliver_stop()), and one requested before Running waits for Running.
    // start() passes that one on while it waits, and the first step does with virtual time; when
    // start() has given up (a timeout) and there are no steps, this is the only place left.
    // deliver_stop() keeps a request for the first step where it has to, and passes it on once.
    if (status.participantName == options_.participant_name)
    {
        // An Error before this participant began to run is a start that failed, also if SIL Kit
        // leaves Error again (start()). Only a status as it comes (on the SIL Kit thread, which
        // also sets the flags): a replay may bring an old Error after a run has begun.
        if (!replayed && status.state == orch::ParticipantState::Error && started()
            && !running_entered_.load(std::memory_order_acquire)
            && !step_entered_.load(std::memory_order_acquire)
            && !starting_entered_.load(std::memory_order_acquire))
        {
            failed_before_start_.store(true, std::memory_order_release);
        }
        if (!replayed && status.state == orch::ParticipantState::Running && started()
            && !failed_before_start_.load(std::memory_order_acquire))
        {
            running_entered_.store(true, std::memory_order_release);
        }
        wake_waiters();
        if (has_finished(PeerStatus{status.state}))
        {
            notify_stop_observer(); // also a stop that another participant asked for
        }
        if (status.state == orch::ParticipantState::Error || status.state == orch::ParticipantState::Running)
        {
            deliver_stop(options_.wait_for_controller_ready && steps_disabled_.load(std::memory_order_acquire));
        }
    }
}

} // namespace vehicle_sil
