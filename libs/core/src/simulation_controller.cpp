// SPDX-License-Identifier: MIT
#include "vehicle_sil/core/simulation_controller.hpp"

#include "deadline_waiter.hpp"
#include "time_gate.hpp"
#include "vehicle_sil/trace/trace.hpp"

#include <silkit/experimental/participant/ParticipantExtensions.hpp>
#include <silkit/experimental/services/orchestration/ISystemController.hpp>
#include <silkit/services/orchestration/string_utils.hpp>

#include <algorithm>
#include <condition_variable>
#include <mutex>
#include <stdexcept>
#include <thread>
#include <utility>

namespace vehicle_sil {
namespace {

namespace orch = SilKit::Services::Orchestration;

std::int64_t wall_ns() noexcept
{
    return std::chrono::duration_cast<std::chrono::nanoseconds>(std::chrono::steady_clock::now().time_since_epoch())
        .count();
}

bool has_any_state(const PeerStatus& status) noexcept
{
    return status.state.has_value();
}

bool reached_communication_ready_or_ended(const PeerStatus& status) noexcept
{
    if (!status.state)
    {
        return false;
    }
    return *status.state == orch::ParticipantState::CommunicationInitialized
           || *status.state == orch::ParticipantState::ReadyToRun
           || *status.state == orch::ParticipantState::Running || has_finished(status);
}

void check_speed(const std::optional<double>& speed)
{
    if (speed && !(*speed >= RealTimePacer::kMinFactor && *speed <= RealTimePacer::kMaxFactor))
    {
        throw std::invalid_argument("SimulationController speed must be within [1e-6, 1e6]");
    }
}

} // namespace

/// The time gate: its state (detail::TimeGate, guarded by `mutex`) and the thread that completes
/// the steps it holds back.
struct SimulationController::Gate
{
    using Wall = std::chrono::steady_clock;

    explicit Gate(const TimeControlOptions& options) :
      model(options.speed, std::chrono::duration_cast<Wall::duration>(options.late_tolerance), options.start_paused)
    {
    }

    mutable std::mutex mutex;
    std::condition_variable cv;    ///< wait_until_paused()
    detail::DeadlineWaiter waiter; ///< the thread (run_gate())
    detail::TimeGate model;
    bool quit = false;
    std::thread thread; ///< completes held steps (run_gate())
    std::uint64_t wake_epoch = 0; ///< monotonic observer-wake epoch, guarded by `mutex`
    std::mutex observer_mutex;    ///< serializes set_gate_observer() and observer() invocation
    std::function<void()> observer;
    std::mutex notified_mutex;           ///< leaf lock (never held across callbacks) for notified_epoch
    std::condition_variable observer_cv; ///< notified when `notified_epoch` advances
    std::uint64_t notified_epoch = 0;    ///< highest observer-wake epoch delivered, guarded by `notified_mutex`

    /// Schedules an observer wake while `mutex` is held; caller MUST pass the returned epoch to
    /// `wake()` immediately after unlocking `mutex`.
    [[nodiscard]] std::uint64_t schedule_observer_wake_locked() noexcept { return ++wake_epoch; }

    /// After a change of `model` (made under `mutex`, called without it).
    /// When `target_epoch` is set, invokes `observer` unless a newer gate transition has already
    /// notified observers (`notified_epoch >= *target_epoch`), then publishes `notified_epoch`.
    void wake(std::optional<std::uint64_t> target_epoch = std::nullopt) noexcept
    {
        cv.notify_all();
        waiter.notify();
        if (!target_epoch)
        {
            return;
        }
        {
            const std::lock_guard lock(observer_mutex);
            {
                const std::lock_guard nlock(notified_mutex);
                if (notified_epoch >= *target_epoch)
                {
                    return;
                }
            }
            if (observer)
            {
                try
                {
                    observer();
                }
                catch (...)
                {
                    // An observer must not disturb gate state transitions.
                }
            }
            {
                const std::lock_guard nlock(notified_mutex);
                if (*target_epoch > notified_epoch)
                {
                    notified_epoch = *target_epoch;
                }
            }
        }
        observer_cv.notify_all();
    }
};

/// The start window (set_start_window()).
struct SimulationController::Window
{
    std::function<void(const StartWindow&)> function;
    std::mutex mutex;
    std::condition_variable cv;
    bool open = false;          ///< the participants wait before their first step (SIL Kit thread)
    bool cancelled = false;     ///< start() gave up, or the controller goes: the function is not called (any more)
    bool released = false;      ///< committed to complete_communication_ready()
    bool function_done = false; ///< window function returned (autonomous_participants: caller thread commits)
    bool running = false;       ///< the function runs
    bool quit = false;          ///< the controller goes: the thread ends even if the window never opened
    std::string error;          ///< what the function threw
    /// run_window(); started by start(). It lives until the window has opened and been completed,
    /// or the controller goes: a window that opens after start() gave up is completed all the same.
    std::thread thread;
};

bool StartWindow::cancelled() const
{
    return cancelled_();
}

SimulationController::SimulationController(SimulationControllerOptions options) : options_(std::move(options))
{
    if (options_.required_participants.empty())
    {
        throw std::invalid_argument("SimulationController needs at least one required participant");
    }
    if (std::find(options_.required_participants.begin(), options_.required_participants.end(),
                  options_.participant_name) != options_.required_participants.end())
    {
        throw std::invalid_argument("SimulationController must not list itself as a required participant");
    }
    if (options_.stop_at && *options_.stop_at <= SimDuration::zero())
    {
        throw std::invalid_argument("SimulationController stop_at must be > 0");
    }
    if (options_.time_control)
    {
        if (options_.time_control->step <= SimDuration::zero())
        {
            throw std::invalid_argument("SimulationController time_control.step must be > 0");
        }
        check_speed(options_.time_control->speed);
        if (options_.time_control->late_tolerance < std::chrono::nanoseconds::zero())
        {
            throw std::invalid_argument("SimulationController time_control.late_tolerance must not be negative");
        }
    }

    ParticipantRuntimeOptions runtimeOptions;
    runtimeOptions.participant_name = options_.participant_name;
    runtimeOptions.registry_uri = options_.registry_uri;
    runtimeOptions.participant_configuration = options_.participant_configuration;
    runtimeOptions.listen_on_network = options_.listen_on_network;
    runtimeOptions.shutdown_timeout = options_.shutdown_timeout;
    runtimeOptions.lifecycle_mode = LifecycleMode::Coordinated;
    if (options_.time_control)
    {
        runtimeOptions.virtual_time = VirtualTimeOptions{options_.time_control->step, std::nullopt};
    }
    else if (options_.stop_at)
    {
        // One step of size stop_at: steps at 0 and at stop_at only, so the controller never
        // holds back the other participants before stop_at.
        runtimeOptions.virtual_time = VirtualTimeOptions{*options_.stop_at, std::nullopt};
    }
    runtime_ = std::make_unique<ParticipantRuntime>(std::move(runtimeOptions));
    for (const auto& name : options_.required_participants)
    {
        runtime_->set_peer_must_stay_running(name, true);
    }
    system_controller_ = SilKit::Experimental::Participant::CreateSystemController(&runtime_->participant());

    if (options_.time_control)
    {
        gate_ = std::make_unique<Gate>(*options_.time_control);
    }
    if (runtime_->uses_virtual_time())
    {
        runtime_->set_step_handler([this](SimTime now, SimDuration) {
            if (now == SimTime{})
            {
                wall_start_ns_.store(wall_ns(), std::memory_order_release);
            }
            if (uses_stop_sync_step())
            {
                const SimDuration stop_at = *options_.stop_at;
                const SimDuration step = options_.time_control ? options_.time_control->step : stop_at;
                if (now.time_since_epoch() == stop_at - step)
                {
                    auto on_sync_step = [this](std::int64_t stop_wall_ns) {
                        if (failed_participant().has_value())
                        {
                            return;
                        }
                        static_cast<void>(runtime_->request_scheduled_stop(
                            "SimulationController: stop_at reached", wall_stop_ns_, stop_wall_ns));
                    };
                    if (stop_at == step && stop_at > std::chrono::nanoseconds(1))
                    {
                        runtime_->arm_start_sync_step(SimTime{stop_at}, std::move(on_sync_step));
                    }
                    else
                    {
                        runtime_->arm_stop_sync_step(SimTime{stop_at}, std::move(on_sync_step));
                    }
                }
                else if (now.time_since_epoch() == stop_at)
                {
                    if (failed_participant().has_value())
                    {
                        return;
                    }
                    if (gate_)
                    {
                        std::uint64_t wake_target = 0;
                        {
                            const std::lock_guard lock(gate_->mutex);
                            gate_->model.begin_last_step(now, Gate::Wall::now());
                            wake_target = gate_->schedule_observer_wake_locked();
                        }
                        gate_->wake(wake_target);
                    }
                }
                return;
            }
            if (options_.stop_at && now.time_since_epoch() >= *options_.stop_at
                && wall_stop_ns_.load(std::memory_order_acquire) < 0)
            {
                // In autonomous-participants mode, a crashed required peer no longer stalls
                // SIL Kit virtual time. Do not mask an already-observed required-peer failure
                // by stopping cleanly as stop_at reached; let watch_simulation() abort it.
                if (options_.autonomous_participants && failed_participant().has_value())
                {
                    return;
                }
                wall_stop_ns_.store(wall_ns(), std::memory_order_release);
                if (gate_)
                {
                    // The last step: the hold is not asked once a stop is requested, so its
                    // lateness is measured here.
                    const std::lock_guard lock(gate_->mutex);
                    gate_->model.begin_last_step(now, Gate::Wall::now());
                }
                runtime_->request_stop("SimulationController: stop_at reached");
            }
        });
        if (uses_stop_sync_step())
        {
            const SimDuration stop_at = *options_.stop_at;
            const SimDuration step = options_.time_control ? options_.time_control->step : stop_at;
            if (stop_at == step && stop_at > std::chrono::nanoseconds(1))
            {
                runtime_->arm_initial_start_sync_step();
            }
        }
    }
    runtime_->set_stop_observer([this] { end_gate(); });
    if (gate_)
    {
        runtime_->set_step_hold([this](SimTime now, SimDuration step) { return hold_step(now, step); });
        gate_->thread = std::thread([this] { run_gate(); }); // last: nothing below may throw
    }
}

SimulationController::~SimulationController()
{
    // The window's function first: it uses what the owner destroys next.
    cancel_window();
    // Then stop: the step handler and the hold use the members below, which are destroyed
    // before runtime_. The window's thread still lives: a window that opens while the stop waits
    // is completed, so that the stop reaches a lifecycle that runs.
    runtime_->stop("SimulationController destroyed");
    end_window();
    if (gate_)
    {
        std::uint64_t wake_target = 0;
        {
            const std::lock_guard lock(gate_->mutex);
            gate_->quit = true;
            wake_target = gate_->schedule_observer_wake_locked();
        }
        gate_->wake(wake_target);
        gate_->thread.join();
    }
}

bool SimulationController::uses_stop_sync_step() const noexcept
{
    if (!options_.autonomous_participants || !options_.stop_at)
    {
        return false;
    }
    const SimDuration stop_at = *options_.stop_at;
    const SimDuration step = options_.time_control ? options_.time_control->step : stop_at;
    return on_step_grid(stop_at, step) && stop_at <= SimDuration::max() - std::chrono::nanoseconds(2);
}

bool SimulationController::stop_sync_cutoff_reached() const noexcept
{
    return uses_stop_sync_step() && runtime_->now().time_since_epoch() >= *options_.stop_at;
}

bool SimulationController::cancel_stop_sync() noexcept
{
    if (!uses_stop_sync_step())
    {
        return true;
    }
    auto pending = ParticipantRuntime::kStopAtPending;
    return wall_stop_ns_.compare_exchange_strong(pending, ParticipantRuntime::kStopAtCancelled) ||
           pending == ParticipantRuntime::kStopAtCancelled;
}

SimulationController::Gate& SimulationController::gate() const
{
    if (!gate_)
    {
        throw std::logic_error("SimulationController: time control needs SimulationControllerOptions::time_control");
    }
    return *gate_;
}

bool SimulationController::hold_step(SimTime now, SimDuration step)
{
    const bool failed_hold = options_.autonomous_participants && failed_participant().has_value();
    auto& g = *gate_;
    bool hold = false;
    std::optional<std::uint64_t> wake_target;
    {
        const std::lock_guard lock(g.mutex);
        hold = g.model.begin_step(now, step, Gate::Wall::now());
        if (failed_hold && !g.model.ended())
        {
            // In autonomous-participants mode, a departed required peer no longer stalls SIL Kit
            // virtual time: freeze the gate at the failure point until abort()/stop() ends it.
            hold = true;
        }
        // Defer observer wakeup on a scenario-guarded step (now > 0) until the guard owner
        // finishes ticking/flushing the step and advances guard_from().
        if (hold && !failed_hold && g.model.settled_paused())
        {
            wake_target = g.schedule_observer_wake_locked();
        }
    }
    if (hold)
    {
        g.wake(wake_target);
    }
    return hold;
}

void SimulationController::run_gate()
{
    auto& g = *gate_;
    trace::set_thread_name("gate");
    std::unique_lock lock(g.mutex);
    while (!g.quit)
    {
        auto at = g.model.release_at();
        if (!at)
        {
            g.waiter.wait(lock);
            continue;
        }
        auto wall = Gate::Wall::now();
        if (wall < *at)
        {
            g.waiter.wait_until(lock, *at);
            continue;
        }
        if (options_.autonomous_participants && !g.model.ended())
        {
            // Check peer failure without holding gate_->mutex: callers of wait_for_peer() hold
            // ParticipantRuntime::peers_mutex_ across their predicate and may query time_state().
            lock.unlock();
            const bool failed_hold = failed_participant().has_value();
            lock.lock();
            if (g.quit)
            {
                break;
            }
            if (failed_hold && !g.model.ended())
            {
                g.waiter.wait(lock);
                continue;
            }
            at = g.model.release_at();
            if (!at)
            {
                g.waiter.wait(lock);
                continue;
            }
            wall = Gate::Wall::now();
            if (wall < *at)
            {
                g.waiter.wait_until(lock, *at);
                continue;
            }
        }
        g.model.released(wall);
        const std::int64_t vt = trace::enabled() ? to_ns(g.model.now()) : -1;
        lock.unlock(); // release_step() takes the runtime's hold lock, which hold_step() holds while taking ours
        {
            const trace::Span traceRelease("gate.release", vt);
            runtime_->release_step();
        }
        lock.lock();
    }
}

void SimulationController::notify_before_stop() noexcept
{
    const std::lock_guard lock(before_stop_mutex_);
    if (before_stop_)
    {
        try
        {
            before_stop_();
        }
        catch (...)
        {
            // A before-stop hook must not disturb shutdown.
        }
    }
}

void SimulationController::end_gate() noexcept
{
    notify_before_stop();
    if (gate_)
    {
        std::uint64_t wake_target = 0;
        {
            const std::lock_guard lock(gate_->mutex);
            gate_->model.end(Gate::Wall::now());
            wake_target = gate_->schedule_observer_wake_locked();
        }
        gate_->wake(wake_target);
    }
}

void SimulationController::pause()
{
    auto& g = gate();
    std::uint64_t wake_target = 0;
    {
        const std::lock_guard lock(g.mutex);
        g.model.pause(Gate::Wall::now());
        wake_target = g.schedule_observer_wake_locked();
    }
    g.wake(wake_target);
}

void SimulationController::pause_at(SimTime t)
{
    auto& g = gate();
    std::uint64_t wake_target = 0;
    {
        const std::lock_guard lock(g.mutex);
        g.model.pause_at(t, Gate::Wall::now());
        wake_target = g.schedule_observer_wake_locked();
    }
    g.wake(wake_target);
}

void SimulationController::resume()
{
    auto& g = gate();
    std::uint64_t wake_target = 0;
    {
        const std::lock_guard lock(g.mutex);
        g.model.resume(Gate::Wall::now());
        wake_target = g.schedule_observer_wake_locked();
    }
    g.wake(wake_target);
}

void SimulationController::run_until(SimTime t)
{
    auto& g = gate();
    std::uint64_t wake_target = 0;
    {
        const std::lock_guard lock(g.mutex);
        g.model.run_until(t, Gate::Wall::now());
        wake_target = g.schedule_observer_wake_locked();
    }
    g.wake(wake_target);
}

void SimulationController::step(SimDuration d)
{
    if (d <= SimDuration::zero())
    {
        throw std::invalid_argument("SimulationController::step() needs d > 0");
    }
    auto& g = gate();
    std::uint64_t wake_target = 0;
    {
        const std::lock_guard lock(g.mutex);
        if (runtime_->stop_requested() || (runtime_->started() && has_finished(PeerStatus{runtime_->state()})))
        {
            throw std::logic_error("SimulationController::step() requires a running, paused simulation");
        }
        g.model.step(d, Gate::Wall::now());
        wake_target = g.schedule_observer_wake_locked();
    }
    g.wake(wake_target);
}

void SimulationController::set_speed(std::optional<double> speed)
{
    check_speed(speed);
    auto& g = gate();
    std::uint64_t wake_target = 0;
    {
        const std::lock_guard lock(g.mutex);
        g.model.set_speed(speed, Gate::Wall::now());
        wake_target = g.schedule_observer_wake_locked();
    }
    g.wake(wake_target);
}

TimeState SimulationController::time_state() const
{
    auto& g = gate();
    TimeState state;
    {
        const std::lock_guard lock(g.mutex);
        state = g.model.state(Gate::Wall::now());
    }
    // A simulation that has ended (or is stopping) no longer stands still anywhere.
    if (runtime_->stop_requested() || (runtime_->started() && has_finished(PeerStatus{runtime_->state()})))
    {
        state.paused = false;
        state.pause_target.reset();
        state.pause_next = false;
        state.step_guarded = false;
    }
    return state;
}

std::optional<SimTime> SimulationController::wait_until_paused(std::chrono::milliseconds timeout)
{
    auto& g = gate();
    const auto deadline = std::chrono::steady_clock::now() + timeout;
    while (true)
    {
        // A simulation that has ended (or is stopping) no longer stands still anywhere, even if it was paused.
        if (runtime_->stop_requested() || (runtime_->started() && has_finished(PeerStatus{runtime_->state()})))
        {
            return std::nullopt;
        }
        {
            std::unique_lock lock(g.mutex);
            if (g.model.ended())
            {
                return std::nullopt;
            }
            if (g.model.settled_paused())
            {
                return g.model.now();
            }
            const auto now = std::chrono::steady_clock::now();
            if (now >= deadline)
            {
                return std::nullopt;
            }
            // Short slices: the end of the lifecycle may also be seen before end_gate() runs.
            g.cv.wait_until(lock, std::min(deadline, now + std::chrono::milliseconds(20)),
                            [&] { return g.model.settled_paused() || g.model.ended(); }); // checked again at the top
        }
    }
}

void SimulationController::guard_from(std::optional<SimTime> t)
{
    auto& g = gate();
    std::optional<std::uint64_t> wake_target;
    {
        const std::lock_guard lock(g.mutex);
        const bool was_step_guarded = g.model.step_guarded();
        g.model.guard_from(t, Gate::Wall::now());
        // Wake observers only when releasing the guard on an already-paused step > 0 (whose
        // hold_step wakeup was deferred until the guard owner finished ticking/flushing).
        // Unpaused per-step guard advances keep wake_target empty (zero wake storm).
        if (was_step_guarded && !g.model.step_guarded() && g.model.paused() && g.model.now() > SimTime{})
        {
            wake_target = g.schedule_observer_wake_locked();
        }
    }
    g.wake(wake_target);
}

void SimulationController::release_startup_guard()
{
    auto& g = gate();
    {
        const std::lock_guard lock(g.mutex);
        g.model.release_startup_guard(Gate::Wall::now());
    }
    g.wake(std::nullopt);
}

bool SimulationController::pause_for_handover()
{
    if (!gate_)
    {
        return false;
    }
    if (runtime_->stop_requested() || runtime_->state() != orch::ParticipantState::Running || failed_participant())
    {
        return false;
    }
    auto& g = *gate_;
    bool paused = false;
    std::optional<std::uint64_t> wake_target;
    {
        const std::lock_guard lock(g.mutex);
        if (!runtime_->stop_requested() && runtime_->state() == orch::ParticipantState::Running && !g.model.ended())
        {
            paused = g.model.pause_for_handover(Gate::Wall::now());
            if (paused && g.model.settled_paused())
            {
                wake_target = g.schedule_observer_wake_locked();
            }
        }
    }
    if (paused)
    {
        g.wake(wake_target);
    }
    return paused;
}

std::optional<SimTime> SimulationController::wait_guarded(std::chrono::milliseconds timeout)
{
    const GuardWaitResult result = wait_guarded_result(timeout);
    return result.status == GuardWaitResult::Status::Guarded ? result.time : std::nullopt;
}

SimulationController::GuardWaitResult SimulationController::wait_guarded_result(std::chrono::milliseconds timeout)
{
    auto& g = gate();
    const auto deadline = std::chrono::steady_clock::now() + timeout;
    while (true)
    {
        // Once the lifecycle has ended (or is being stopped), no step is held any more.
        if (runtime_->stop_requested() || (runtime_->started() && has_finished(PeerStatus{runtime_->state()})))
        {
            return {GuardWaitResult::Status::Ended, std::nullopt};
        }
        std::unique_lock lock(g.mutex);
        if (g.model.ended())
        {
            return {GuardWaitResult::Status::Ended, std::nullopt};
        }
        if (g.model.guarded())
        {
            return {GuardWaitResult::Status::Guarded, g.model.now()};
        }
        const auto now = std::chrono::steady_clock::now();
        if (now >= deadline)
        {
            return {GuardWaitResult::Status::TimedOut, std::nullopt};
        }
        // Short slices: the end of the lifecycle may also be seen before end_gate() runs.
        g.cv.wait_until(lock, std::min(deadline, now + std::chrono::milliseconds(20)),
                        [&] { return g.model.guarded() || g.model.ended(); });
    }
}

void SimulationController::set_gate_observer(std::function<void()> observer)
{
    auto& g = gate();
    const std::lock_guard lock(g.observer_mutex);
    g.observer = std::move(observer);
}

bool SimulationController::wait_gate_observer_settled(std::chrono::milliseconds timeout) const
{
    if (!gate_)
    {
        return true;
    }
    auto& g = *gate_;
    std::uint64_t target = 0;
    {
        const std::lock_guard lock(g.mutex);
        target = g.wake_epoch;
    }
    const auto deadline = std::chrono::steady_clock::now() + timeout;
    std::unique_lock lock(g.notified_mutex);
    return g.observer_cv.wait_until(lock, deadline, [&] { return g.notified_epoch >= target; });
}

void SimulationController::set_before_stop(std::function<void()> hook)
{
    const std::lock_guard lock(before_stop_mutex_);
    before_stop_ = std::move(hook);
}

void SimulationController::set_start_window(std::function<void(const StartWindow& window)> window)
{
    if (!window)
    {
        throw std::invalid_argument("SimulationController::set_start_window(): the function is empty");
    }
    if (window_ || runtime_->started())
    {
        throw std::logic_error("SimulationController::set_start_window() must be called once, before start()");
    }
    auto w = std::make_unique<Window>();
    w->function = std::move(window);
    runtime_->set_communication_ready_handler_async([w = w.get()] {
        {
            const std::lock_guard lock(w->mutex);
            w->open = true;
        }
        w->cv.notify_all();
    });
    window_ = std::move(w);
}

void SimulationController::run_window(std::chrono::steady_clock::time_point deadline)
{
    auto& w = *window_;
    {
        std::unique_lock lock(w.mutex);
        w.cv.wait(lock, [&] { return w.open || w.quit; });
        if (!w.open)
        {
            return; // the controller goes and the window never opened: nothing to complete
        }
        if (w.cancelled)
        {
            if (options_.autonomous_participants)
            {
                // In autonomous-participants mode, entering ReadyToRun releases the autonomous
                // participants to start; never advance once start() has given up.
                lock.unlock();
                runtime_->wake_waiters();
                return;
            }
            // It opened after start() had given up: the function is not called, but the window
            // is completed, so that every participant gets to its first step and can be stopped
            // in order.
            lock.unlock();
            runtime_->complete_communication_ready();
            return;
        }
        w.running = true; // under the lock that start() takes to give up: it then waits for the function
    }
    const StartWindow window(deadline, [this, &w] {
        {
            const std::lock_guard lock(w.mutex);
            if (w.cancelled)
            {
                return true;
            }
        }
        return runtime_->stop_requested() || has_finished(PeerStatus{runtime_->state()});
    });
    std::string error;
    try
    {
        w.function(window);
    }
    catch (const std::exception& e)
    {
        error = *e.what() != '\0' ? e.what() : "exception without message";
    }
    catch (...)
    {
        error = "unknown exception";
    }
    if (options_.autonomous_participants)
    {
        // In autonomous-participants mode, start()'s calling thread exclusively evaluates give_up
        // and owns the commit-vs-abort decision (calling complete_communication_ready() only if
        // start() has not given up). Signal completion and wake the caller thread immediately.
        {
            const std::lock_guard lock(w.mutex);
            w.error = std::move(error);
            w.running = false;
            w.function_done = true;
        }
        w.cv.notify_all();
        runtime_->wake_waiters();
        return;
    }
    {
        const std::lock_guard lock(w.mutex);
        w.error = std::move(error);
        w.running = false;
        w.released = true;
    }
    w.cv.notify_all();
    // In every case: nobody's first step runs before this.
    runtime_->complete_communication_ready();
}

void SimulationController::cancel_window() noexcept
{
    if (!window_)
    {
        return;
    }
    std::unique_lock lock(window_->mutex);
    window_->cancelled = true;
    window_->cv.notify_all();
    // The function sees StartWindow::cancelled() and returns.
    window_->cv.wait(lock, [this] { return !window_->running; });
}

void SimulationController::end_window() noexcept
{
    if (!window_)
    {
        return;
    }
    {
        const std::lock_guard lock(window_->mutex);
        window_->quit = true;
    }
    window_->cv.notify_all();
    if (window_->thread.joinable())
    {
        window_->thread.join();
    }
}

void SimulationController::start(std::chrono::milliseconds timeout, const std::function<std::string()>& give_up)
{
    // No limit: the deadline that never comes (give_up decides). Waits go in slices then, so no
    // duration is added to "now" that does not fit.
    const bool limited = timeout != kNoStartLimit;
    const auto deadline = limited ? std::chrono::steady_clock::now() + timeout : std::chrono::steady_clock::time_point::max();
    auto remaining = [&] {
        return limited ? std::max(std::chrono::milliseconds(0), std::chrono::duration_cast<std::chrono::milliseconds>(
                                                                    deadline - std::chrono::steady_clock::now()))
                       : kNoStartLimit;
    };
    constexpr std::chrono::milliseconds kSlice{200};

    // A participant has connected once its first lifecycle status (ServicesCreated) is known.
    // The workflow configuration is published only then, as sil-kit-system-controller does,
    // so that every required participant receives it.
    for (const auto& name : options_.required_participants)
    {
        while (!runtime_->wait_for_peer(name, has_any_state, std::min(remaining(), kSlice)))
        {
            if (give_up)
            {
                if (std::string why = give_up(); !why.empty())
                {
                    throw std::runtime_error("SimulationController: the start was given up: " + why);
                }
            }
            if (remaining() > std::chrono::milliseconds(0))
            {
                continue;
            }
            const std::vector<std::string> missing = missing_participants();
            std::string names;
            for (const auto& m : missing.empty() ? std::vector<std::string>{name} : missing)
            {
                names += (names.empty() ? "'" : ", '") + m + "'";
            }
            throw std::runtime_error("SimulationController: required participant" + std::string(missing.size() > 1 ? "s " : " ") +
                                     names + " did not connect within " +
                                     std::to_string(timeout.count()) + " ms");
        }
    }

    const auto first_left_before_start = [this]() -> std::string {
        for (const auto& name : options_.required_participants)
        {
            const PeerStatus status = runtime_->peer_status(name);
            if (has_finished(status))
            {
                return "required participant '" + name + "' left the simulation before it started (state " +
                       orch::to_string(*status.state) + ")";
            }
        }
        return {};
    };

    if (options_.autonomous_participants)
    {
        // Wait until every required autonomous participant has finished service discovery and
        // subscription setup (CommunicationInitialized) before publishing the controller-only
        // workflow, so every synchronized participant knows all peers before step 0.
        for (const auto& name : options_.required_participants)
        {
            while (!runtime_->wait_for_peer(name, reached_communication_ready_or_ended, std::min(remaining(), kSlice)))
            {
                if (give_up)
                {
                    if (std::string why = give_up(); !why.empty())
                    {
                        throw std::runtime_error("SimulationController: the start was given up: " + why);
                    }
                }
                if (std::string left = first_left_before_start(); !left.empty())
                {
                    throw std::runtime_error("SimulationController: " + left);
                }
                if (remaining() > std::chrono::milliseconds(0))
                {
                    continue;
                }
                throw std::runtime_error("SimulationController: required participant '" + name +
                                         "' did not reach CommunicationInitialized within " +
                                         std::to_string(timeout.count()) + " ms");
            }
            if (give_up)
            {
                if (std::string why = give_up(); !why.empty())
                {
                    throw std::runtime_error("SimulationController: the start was given up: " + why);
                }
            }
            if (std::string left = first_left_before_start(); !left.empty())
            {
                throw std::runtime_error("SimulationController: " + left);
            }
        }
    }

    std::vector<std::string> workflow;
    if (options_.autonomous_participants)
    {
        workflow.push_back(options_.participant_name);
    }
    else
    {
        workflow = options_.required_participants;
        workflow.push_back(options_.participant_name);
    }
    system_controller_->SetWorkflowConfiguration(orch::WorkflowConfiguration{workflow});

    std::function<std::string()> start_give_up = give_up;
    if (options_.autonomous_participants)
    {
        // Runs exclusively on the calling thread of start(): before release, snapshots window
        // completion under window_->mutex prior to evaluating give_up, required-peer departures,
        // stop requests, and the single start deadline so complete_communication_ready() commits
        // only if none fired; after release, continues evaluating give_up, required-peer
        // departures, and the deadline until this controller reaches Running.
        start_give_up = [this, &give_up, &first_left_before_start, limited, deadline, timeout]() -> std::string {
            bool already_released = false;
            bool ready_to_commit = false;
            if (window_)
            {
                const std::lock_guard lock(window_->mutex);
                already_released = window_->released;
                if (!already_released)
                {
                    ready_to_commit = window_->function_done && !window_->cancelled;
                }
            }
            std::string why;
            if (give_up)
            {
                why = give_up();
            }
            if (why.empty())
            {
                why = first_left_before_start();
            }
            if (why.empty() && window_ && !already_released && runtime_->stop_requested())
            {
                why = "stop requested";
            }
            if (!why.empty())
            {
                if (window_ && !already_released)
                {
                    {
                        const std::lock_guard lock(window_->mutex);
                        window_->cancelled = true;
                    }
                    window_->cv.notify_all();
                }
                return why;
            }
            if (window_)
            {
                if (!already_released)
                {
                    if (limited && std::chrono::steady_clock::now() >= deadline)
                    {
                        {
                            const std::lock_guard lock(window_->mutex);
                            window_->cancelled = true;
                        }
                        window_->cv.notify_all();
                        throw StartTimeoutError("SIL Kit lifecycle of '" + options_.participant_name +
                                                "' did not reach Running within " + std::to_string(timeout.count()) +
                                                " ms, state: " + orch::to_string(runtime_->state()));
                    }
                    if (ready_to_commit && !runtime_->failed_before_start_.load(std::memory_order_acquire) &&
                        !has_finished(PeerStatus{runtime_->state()}))
                    {
                        {
                            const std::lock_guard lock(window_->mutex);
                            window_->released = true;
                        }
                        window_->cv.notify_all();
                        runtime_->complete_communication_ready();
                    }
                }
                else if (limited && std::chrono::steady_clock::now() >= deadline)
                {
                    const bool running_entered = runtime_->running_entered_.load(std::memory_order_acquire);
                    const bool step_entered = runtime_->step_entered_.load(std::memory_order_acquire);
                    const bool starting_entered = runtime_->starting_entered_.load(std::memory_order_acquire);
                    const auto current = runtime_->state();
                    if (current == orch::ParticipantState::Running || running_entered || step_entered ||
                        (starting_entered && current != orch::ParticipantState::ReadyToRun) ||
                        runtime_->failed_before_start_.load(std::memory_order_acquire) ||
                        has_finished(PeerStatus{current}))
                    {
                        return {};
                    }
                    throw std::runtime_error("SimulationController: the start was released, but '" +
                                             options_.participant_name + "' did not reach Running within " +
                                             std::to_string(timeout.count()) + " ms, state: " +
                                             orch::to_string(current));
                }
            }
            return {};
        };
    }
    if (window_)
    {
        const std::lock_guard lock(window_->mutex);
        if (!window_->thread.joinable())
        {
            window_->thread = std::thread([this, deadline] { run_window(deadline); });
        }
    }
    try
    {
        // When autonomous_participants has a start window, start_give_up owns the start deadline
        // both before committing complete_communication_ready() (throwing StartTimeoutError only
        // when step 0 was not released) and after release while waiting to reach Running.
        const auto runtime_timeout = (options_.autonomous_participants && window_) ? kNoStartLimit : remaining();
        runtime_->start(runtime_timeout, start_give_up);
    }
    catch (...)
    {
        // The function is told to give up and waited for: once start() has returned, either way,
        // it does not run any more (what it uses may be destroyed). The thread stays: if the
        // window opens later, it completes it (except in autonomous_participants mode).
        cancel_window();
        throw;
    }
    if (window_)
    {
        // Running: the window was completed, so the thread is on its way out.
        window_->thread.join();
    }
    // Every required participant was ReadyToRun for the controller to reach Running, and is now on
    // its way to Running too. Wait until each has reached Running (or already finished) before
    // returning, so that an immediate abort() right after start() does not catch a participant
    // still in ReadyToRun before it has begun to run.
    const auto reached_running_or_ended = [](const PeerStatus& status) {
        return is_running(status) || has_finished(status);
    };
    bool stopWaiting = false;
    for (const auto& name : options_.required_participants)
    {
        while (!stopWaiting && !has_finished(PeerStatus{runtime_->state()}) &&
               !runtime_->wait_for_peer(name, reached_running_or_ended, std::min(remaining(), kSlice)))
        {
            if (give_up)
            {
                if (std::string why = give_up(); !why.empty())
                {
                    if (options_.autonomous_participants)
                    {
                        throw std::runtime_error("SimulationController: the start was given up: " + why);
                    }
                    stopWaiting = true;
                    break;
                }
            }
            if (remaining() <= std::chrono::milliseconds(0))
            {
                if (options_.autonomous_participants)
                {
                    throw std::runtime_error("SimulationController: required participant '" + name +
                                             "' did not reach Running within " + std::to_string(timeout.count()) +
                                             " ms");
                }
                stopWaiting = true;
            }
        }
    }
    if (window_)
    {
        const std::lock_guard lock(window_->mutex);
        if (!window_->error.empty())
        {
            throw std::runtime_error("SimulationController: the start window failed: " + window_->error);
        }
    }
}

std::vector<std::string> SimulationController::missing_participants() const
{
    std::vector<std::string> missing;
    for (const auto& name : options_.required_participants)
    {
        if (!has_any_state(runtime_->peer_status(name)))
        {
            missing.push_back(name);
        }
    }
    return missing;
}

std::optional<orch::ParticipantState> SimulationController::wait_until_finished(std::chrono::milliseconds timeout)
{
    return runtime_->wait_until_finished(timeout);
}

std::optional<orch::ParticipantState> SimulationController::wait_until_finished(
    std::chrono::milliseconds timeout, const std::function<bool()>& should_wake)
{
    return runtime_->wait_until_finished(timeout, should_wake);
}

void SimulationController::stop(std::string_view reason) noexcept
{
    notify_before_stop();
    runtime_->stop(reason);
}

void SimulationController::abort() noexcept
{
    end_gate(); // the run ends here, not when the abort has gone round
    runtime_->mark_aborted();
    try
    {
        system_controller_->AbortSimulation();
    }
    catch (const std::exception&)
    {
        // Best effort: destroying the participant disconnects it anyway.
    }
}

std::optional<std::string> SimulationController::failed_participant() const
{
    // Once the controller stops the simulation, the others leave on purpose.
    if (runtime_->stop_requested() || runtime_->state() != orch::ParticipantState::Running)
    {
        return std::nullopt;
    }
    if (auto failed = runtime_->first_finished_required_peer(options_.required_participants))
    {
        if (options_.autonomous_participants &&
            (runtime_->state() != orch::ParticipantState::Running || runtime_->stop_requested()))
        {
            return std::nullopt;
        }
        return failed;
    }
    return std::nullopt;
}

PeerStopAcceptResult SimulationController::accept_individual_stop(
    const std::string& participant, const std::function<bool()>& global_stop_pending)
{
    if (!options_.autonomous_participants)
    {
        return PeerStopAcceptResult{PeerStopAcceptStatus::ControllerNotRunning, {}};
    }
    return runtime_->accept_individual_stop(participant, options_.required_participants, global_stop_pending);
}

std::optional<PeerStopAcceptResult> SimulationController::accept_individual_stop_guarded(
    const std::string& participant, const std::function<void(const std::function<void()>& commit)>& with_gate,
    const std::function<bool()>& global_stop_pending)
{
    if (!options_.autonomous_participants)
    {
        return PeerStopAcceptResult{PeerStopAcceptStatus::ControllerNotRunning, {}};
    }
    return runtime_->accept_individual_stop_guarded(participant, options_.required_participants, with_gate,
                                                    global_stop_pending);
}

PeerStopAcceptResult SimulationController::check_individual_stop_commit(
    const std::function<bool()>& global_stop_pending) const
{
    if (!options_.autonomous_participants)
    {
        return PeerStopAcceptResult{PeerStopAcceptStatus::ControllerNotRunning, {}};
    }
    return runtime_->check_individual_stop_commit(options_.required_participants, global_stop_pending);
}

PeerStopAcceptResult SimulationController::commit_startup_peer_obligation(
    const std::string& participant, bool must_stay_running, const std::function<bool()>& global_stop_pending,
    bool check_lifecycle_state)
{
    if (!options_.autonomous_participants)
    {
        return PeerStopAcceptResult{PeerStopAcceptStatus::ControllerNotRunning, {}};
    }
    return runtime_->commit_startup_peer_obligation(participant, must_stay_running, options_.required_participants,
                                                    global_stop_pending, check_lifecycle_state);
}

std::optional<PeerStopAcceptResult> SimulationController::commit_startup_peer_obligation_guarded(
    const std::string& participant, bool must_stay_running,
    const std::function<void(const std::function<void()>& commit)>& with_gate,
    const std::function<bool()>& global_stop_pending)
{
    if (!options_.autonomous_participants)
    {
        return PeerStopAcceptResult{PeerStopAcceptStatus::ControllerNotRunning, {}};
    }
    return runtime_->commit_startup_peer_obligation_guarded(
        participant, must_stay_running, options_.required_participants, with_gate, global_stop_pending);
}

bool SimulationController::is_peer_required_running(const std::string& participant) const
{
    return runtime_->is_peer_must_stay_running(participant);
}

std::optional<std::chrono::nanoseconds> SimulationController::wall_time_to_stop_at() const
{
    const auto start = wall_start_ns_.load(std::memory_order_acquire);
    const auto stop = wall_stop_ns_.load(std::memory_order_acquire);
    if (start < 0 || stop < 0)
    {
        return std::nullopt;
    }
    return std::chrono::nanoseconds(stop - start);
}

} // namespace vehicle_sil
