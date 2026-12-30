// SPDX-License-Identifier: MIT
#include "vehicle_sil/simulation/simulation.hpp"

#include "simulation_internal.hpp"

#include "vehicle_sil/core/simulation_controller.hpp"
#include "vehicle_sil/core/simulation_watch.hpp"
#include "vehicle_sil/local/local_bench.hpp"
#include "vehicle_sil/peer/peer.hpp"

#include <silkit/services/orchestration/string_utils.hpp>
#include <silkit/vendor/CreateSilKitRegistry.hpp>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdlib>
#include <optional>
#include <stdexcept>
#include <string>
#include <thread>
#include <utility>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <poll.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

namespace vehicle_sil {

namespace orch = SilKit::Services::Orchestration;

namespace {

constexpr const char* kWho = "vehicle_sil::Simulation: ";
constexpr const char* kControllerName = "SimulationController";
/// How often a run looks for a failed participant while it waits for the end.
constexpr std::chrono::milliseconds kPoll{50};
/// How long the participants of this process may take to end once the simulation ended.
/// Tests may scale it via detail::set_end_wait().
std::atomic<std::chrono::milliseconds::rep> end_wait_ms{10000};
/// After a failure under a controller elsewhere: how long the ECUs of this process wait for
/// that controller to abort the simulation before they stop (see
/// Simulation::SilKitRun::wait_for_the_abort()). The tools of this project look every 50 ms and
/// abort when a participant is in Error. Tests shorten it (detail::set_abort_wait()).
std::atomic<std::chrono::milliseconds::rep> abort_wait_ms{5000};
thread_local bool g_scoped_cooperative_stop_stdin = false;

std::chrono::milliseconds current_end_wait() noexcept
{
    return std::chrono::milliseconds(end_wait_ms.load(std::memory_order_relaxed));
}

std::string join(const std::vector<std::string>& parts)
{
    std::string out;
    for (const auto& p : parts)
    {
        out += (out.empty() ? "" : "; ") + p;
    }
    return out;
}

std::string state_text(const std::optional<orch::ParticipantState>& state)
{
    return state ? orch::to_string(*state) : std::string("unknown");
}

bool is_controller_normal_end(std::optional<orch::ParticipantState> state) noexcept
{
    return state == orch::ParticipantState::Stopping || state == orch::ParticipantState::Stopped
           || state == orch::ParticipantState::ShuttingDown || state == orch::ParticipantState::Shutdown;
}

std::chrono::steady_clock::time_point deadline_after(std::chrono::milliseconds timeout) noexcept
{
    const auto now = std::chrono::steady_clock::now();
    if (timeout <= std::chrono::milliseconds::zero())
    {
        return now;
    }
    const auto max_ms =
        std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::time_point::max() - now);
    return timeout >= max_ms ? std::chrono::steady_clock::time_point::max() : now + timeout;
}

} // namespace

struct Simulation::LocalRun
{
    LocalBench can;
};

struct Simulation::SilKitRun
{
    // Destroyed bottom-up: the peers (the one added last first, see the destructor), the
    // controller, the registry.
    std::unique_ptr<SilKit::Vendor::Vector::ISilKitRegistry> registry;
    SilKitOptions options;
    std::string uri;
    std::unique_ptr<SimulationController> controller;
    std::vector<std::string> names; ///< of the ECUs, in the order added
    std::vector<std::unique_ptr<Peer>> peers;
    SimTime now{};
    bool ran = false;
    bool watch_cooperative_stop_stdin = false;

    SilKitRun() = default;
    SilKitRun(const SilKitRun&) = delete;
    SilKitRun& operator=(const SilKitRun&) = delete;
    ~SilKitRun()
    {
        while (!peers.empty())
        {
            peers.pop_back(); // Peer::~Peer() stops it
        }
        controller.reset();
    }

    [[nodiscard]] bool name_is_taken(const std::string& name) const
    {
        return std::find(names.begin(), names.end(), name) != names.end()
               || std::find(options.other_participants.begin(), options.other_participants.end(), name)
                      != options.other_participants.end()
               || name == kControllerName;
    }

    [[nodiscard]] bool any_peer_failed() const
    {
        return std::any_of(peers.begin(), peers.end(), [](const auto& p) { return p->failed(); });
    }

    [[nodiscard]] bool any_peer_stop_requested() const
    {
        return std::any_of(peers.begin(), peers.end(), [](const auto& p) { return p->runtime().stop_requested(); });
    }

    [[nodiscard]] std::vector<Peer*> peer_pointers() const
    {
        std::vector<Peer*> out;
        out.reserve(peers.size());
        for (const auto& p : peers)
        {
            out.push_back(p.get());
        }
        return out;
    }

    /// The ECUs that failed first, then the others, each group in the order they were added:
    /// what a failed run does to the rest of the simulation must not depend on that order. A
    /// failed ECU goes from Error to Shutdown; only then is the stop of another ECU, in
    /// Coordinated mode, an ordinary stop of the whole simulation (while an ECU is in Error it
    /// would stop that ECU alone). So a run that nobody aborted leaves no other process behind
    /// in a simulation that is in Error. Without a failure the order is the one of add().
    void stop_all(std::string_view reason) noexcept
    {
        std::vector<bool> stopFirst(peers.size(), false);
        for (std::size_t i = 0; i < peers.size(); ++i)
        {
            stopFirst[i] = peers[i]->failed();
        }
        for (const bool first : {true, false})
        {
            for (std::size_t i = 0; i < peers.size(); ++i)
            {
                if (stopFirst[i] == first)
                {
                    peers[i]->stop(reason);
                }
            }
        }
        if (controller)
        {
            controller->stop(reason);
        }
    }

    /// The network check of the ECU `ecu` (its peer `self`, see detail::set_network_check()):
    /// std::invalid_argument if another ECU of this process has a network of another kind whose
    /// name in the simulation is `network` (the names after SilKitOptions::network_names). The
    /// participants of other processes are not seen.
    void require_network_kind(const Peer& self, const std::string& ecu, const std::string& network,
                              NetworkKind kind, const std::string& call) const
    {
        for (std::size_t i = 0; i < peers.size(); ++i)
        {
            if (peers[i].get() == &self)
            {
                continue;
            }
            const auto other = detail::simulation_network_kind(*peers[i], network);
            if (other && *other != kind)
            {
                throw std::invalid_argument(std::string(kWho) + call + " of the ECU \"" + ecu + "\": \"" + network +
                                            "\" is " + std::string(detail::network_kind_with_article(*other)) +
                                            " network of the ECU \"" + names[i] + "\" (made by " +
                                            std::string(detail::network_kind_calls(*other)) + "); " +
                                            std::string(detail::network_kind_with_article(kind)) +
                                            " network needs a name of its own");
            }
        }
    }

    /// Before a run, while nothing is started: std::invalid_argument for a name of
    /// SilKitOptions::j1939_nodes that is not an ECU here, and for entries that no node took.
    void require_j1939_nodes() const;
    void run(std::optional<SimDuration> stop_at);

private:
    /// Before starting autonomous late-join peers, waits within `start_deadline` until
    /// SimulationController is Running and connected. Returns false if the simulation already
    /// ended normally or cooperative stdin EOF arrived (0 steps, clean exit). Throws
    /// SimulationError on controller Error / peer stop request, or StartTimeoutError on expiry.
    bool wait_for_late_join_controller(std::chrono::steady_clock::time_point start_deadline);
    /// Waits for the end of the simulation of this process's controller; on a failure, aborts
    /// it. Returns why participants other than the ECUs (or the controller) failed.
    std::vector<std::string> watch_with_controller(bool& failure);
    /// Waits until every ECU ended, or one failed. Returns any controller/autonomous-stop failure reasons.
    std::vector<std::string> watch_without_controller(std::vector<std::optional<orch::ParticipantState>>& states,
                                                      bool& failure);
    /// After a failure under a controller elsewhere: waits (up to the abort wait) until no ECU
    /// of this process is Running, Paused or in Error any more, which the controller's abort
    /// does. Nobody is stopped meanwhile.
    void wait_for_the_abort();
};

void Simulation::SilKitRun::require_j1939_nodes() const
{
    for (const auto& [ecu, entries] : options.j1939_nodes)
    {
        if (std::find(names.begin(), names.end(), ecu) == names.end())
        {
            std::string ecus;
            for (const auto& name : names)
            {
                ecus += (ecus.empty() ? "'" : ", '") + name + "'";
            }
            throw std::invalid_argument(std::string(kWho) + "SilKitOptions::j1939_nodes has entries for '" + ecu +
                                        "', which is not an ECU of this simulation (its ECUs: " +
                                        (ecus.empty() ? "none" : ecus) + ")");
        }
    }
    // start_together() refuses the entries that no node took as well, before it starts a peer.
    // By then the run has its controller and counts as run: here nothing is started yet, and
    // the caller can add the node and run.
    for (const auto& peer : peers)
    {
        detail::require_j1939_nodes_taken(*peer);
    }
}

void Simulation::SilKitRun::run(std::optional<SimDuration> stop_at)
{
    const std::vector<Peer*> list = peer_pointers();
    if (stop_at)
    {
        // The steps at or after the end do nothing, however late the controller's stop
        // reaches a participant.
        for (auto* p : list)
        {
            detail::set_virtual_time_end(*p, SimTime{} + *stop_at);
        }
    }
    if (options.controller)
    {
        SimulationControllerOptions c;
        c.participant_name = kControllerName;
        c.registry_uri = uri;
        c.participant_configuration = options.participant_configuration;
        c.required_participants = names;
        c.required_participants.insert(c.required_participants.end(), options.other_participants.begin(),
                                       options.other_participants.end());
        c.stop_at = stop_at;
        controller = std::make_unique<SimulationController>(std::move(c));
    }
    try
    {
        if (controller)
        {
            start_together(*controller, list, options.start_timeout);
        }
        else if (options.autonomous_late_join)
        {
            const auto start_deadline = deadline_after(options.start_timeout);
            if (!wait_for_late_join_controller(start_deadline))
            {
                stop_all("vehicle_sil::Simulation: the run ended");
                return;
            }
            const auto current_time = std::chrono::steady_clock::now();
            if (current_time >= start_deadline)
            {
                throw StartTimeoutError(std::string(kControllerName) +
                                        " did not reach Running before start_timeout expired");
            }
            std::chrono::milliseconds remaining = options.start_timeout;
            if (start_deadline != std::chrono::steady_clock::time_point::max())
            {
                remaining = std::chrono::ceil<std::chrono::milliseconds>(start_deadline - current_time);
                if (remaining <= std::chrono::milliseconds::zero())
                {
                    remaining = std::chrono::milliseconds{1};
                }
            }
            start_together(list, remaining);
        }
        else
        {
            start_together(list, options.start_timeout);
        }
    }
    catch (...)
    {
        stop_all("vehicle_sil::Simulation: the start failed");
        throw;
    }

    bool failure = false;
    std::vector<std::string> others;
    std::vector<std::optional<orch::ParticipantState>> states(peers.size());
    if (controller)
    {
        others = watch_with_controller(failure);
        if (!failure)
        {
            // The simulation ended: every participant is on its way out.
            const auto deadline = std::chrono::steady_clock::now() + current_end_wait();
            for (std::size_t i = 0; i < peers.size(); ++i)
            {
                const auto left = std::chrono::duration_cast<std::chrono::milliseconds>(deadline - std::chrono::steady_clock::now());
                states[i] = peers[i]->wait(std::max(left, std::chrono::milliseconds::zero()));
            }
        }
    }
    else
    {
        others = watch_without_controller(states, failure);
        if (failure && any_peer_failed())
        {
            wait_for_the_abort();
        }
    }
    // Without a controller, stopping an ECU that did not fail ends the simulation for the others
    // too (the Coordinated stop); after a failure, wait_for_the_abort() has given the controller
    // elsewhere its chance to see the failure first. If it did not abort, the failed ECUs are
    // stopped first (stop_all()), and the stop of the others then ends the simulation in order.
    stop_all("vehicle_sil::Simulation: the run ended");

    std::vector<std::string> failures;
    for (std::size_t i = 0; i < peers.size(); ++i)
    {
        if (peers[i]->failed())
        {
            failures.push_back(names[i] + ": " + peers[i]->error());
        }
    }
    failures.insert(failures.end(), others.begin(), others.end());
    if (failures.empty() && !failure)
    {
        for (std::size_t i = 0; i < peers.size(); ++i)
        {
            if (states[i] != orch::ParticipantState::Shutdown)
            {
                failures.push_back(names[i] + ": did not end the simulation normally (state " + state_text(states[i]) + ")");
            }
        }
    }
    if (failure && failures.empty())
    {
        failures.emplace_back("the simulation failed");
    }
    if (!failures.empty())
    {
        throw SimulationError(join(failures));
    }
}

bool Simulation::SilKitRun::wait_for_late_join_controller(std::chrono::steady_clock::time_point start_deadline)
{
    const bool watch_stdin_eof = watch_cooperative_stop_stdin && detail::stdin_is_dedicated_pipe();
    bool first_iteration = true;
    for (;;)
    {
        for (auto& peer : peers)
        {
            ParticipantRuntime& rt = peer->runtime();
            const auto peek_state = rt.peer_status(kControllerName).state;
            if (first_iteration || !peek_state.has_value()
                || (*peek_state == orch::ParticipantState::Running && !rt.is_peer_connected(kControllerName)))
            {
                rt.refresh_peer_statuses();
            }
        }
        first_iteration = false;

        std::vector<std::uint64_t> gens(peers.size());
        for (std::size_t i = 0; i < peers.size(); ++i)
        {
            gens[i] = peers[i]->runtime().peer_generation();
        }

        bool all_running_connected = true;
        bool saw_error = false;
        bool saw_normal_end = false;
        bool saw_aborting = false;
        std::size_t wait_peer = 0;

        for (std::size_t i = 0; i < peers.size(); ++i)
        {
            ParticipantRuntime& rt = peers[i]->runtime();
            const auto ctrl_state = rt.peer_status(kControllerName).state;
            const bool connected = rt.is_peer_connected(kControllerName);
            if (ctrl_state == orch::ParticipantState::Error)
            {
                saw_error = true;
                break;
            }
            if (is_controller_normal_end(ctrl_state))
            {
                saw_normal_end = true;
            }
            if (ctrl_state == orch::ParticipantState::Aborting)
            {
                saw_aborting = true;
            }
            if (!(ctrl_state == orch::ParticipantState::Running && connected))
            {
                if (all_running_connected)
                {
                    wait_peer = i;
                }
                all_running_connected = false;
            }
        }

        if (any_peer_failed())
        {
            std::vector<std::string> failures;
            for (std::size_t i = 0; i < peers.size(); ++i)
            {
                if (peers[i]->failed())
                {
                    failures.push_back(names[i] + ": " + peers[i]->error());
                }
            }
            throw SimulationError(failures.empty() ? std::string("the simulation failed") : join(failures));
        }
        // Controller Error always takes precedence over cooperative stdin EOF.
        if (saw_error)
        {
            throw SimulationError(std::string(kControllerName) + ": left the simulation abnormally (state Error)");
        }
        if (saw_normal_end)
        {
            return false;
        }
        if (any_peer_stop_requested())
        {
            std::vector<std::string> stopped;
            for (std::size_t i = 0; i < peers.size(); ++i)
            {
                if (peers[i]->runtime().stop_requested())
                {
                    stopped.push_back(names[i] + ": stopped itself before the simulation ended");
                }
            }
            throw SimulationError(stopped.empty() ? std::string("stopped itself before the simulation ended")
                                                  : join(stopped));
        }
        if (!saw_aborting && watch_stdin_eof && detail::poll_stdin_pipe_eof())
        {
            bool latest_aborting = false;
            for (auto& peer : peers)
            {
                ParticipantRuntime& rt = peer->runtime();
                rt.refresh_peer_statuses();
                const auto latest = rt.peer_status(kControllerName).state;
                if (latest == orch::ParticipantState::Error)
                {
                    throw SimulationError(std::string(kControllerName) +
                                          ": left the simulation abnormally (state Error)");
                }
                if (latest == orch::ParticipantState::Aborting)
                {
                    latest_aborting = true;
                }
            }
            if (!latest_aborting)
            {
                return false;
            }
        }
        if (all_running_connected)
        {
            return true;
        }
        const auto current_time = std::chrono::steady_clock::now();
        if (current_time >= start_deadline)
        {
            throw StartTimeoutError(std::string(kControllerName) +
                                    " did not reach Running before start_timeout expired");
        }
        const auto slice = std::min(current_time + kPoll, start_deadline);
        static_cast<void>(peers[wait_peer]->runtime().wait_for_peer_change(gens[wait_peer], slice));
    }
}

std::vector<std::string> Simulation::SilKitRun::watch_with_controller(bool& failure)
{
    std::vector<std::string> others;
    WatchOptions watch;
    watch.poll = kPoll;
    watch.failed = [this] { return any_peer_failed(); };
    // Before the abort, as the participants were then: whether the one that left is an ECU of
    // this process that failed (reported with its own error) or another participant.
    watch.before_abort = [this, &others](const WatchResult& why) {
        if (const auto& failed = why.failure)
        {
            const auto own = std::find(names.begin(), names.end(), failed->participant);
            if (own == names.end() || !peers[static_cast<std::size_t>(own - names.begin())]->failed())
            {
                others.push_back(failed->participant + ": " + failed->reason);
            }
        }
    };
    const WatchResult watched = watch_simulation(*controller, watch);
    if (watched.end == WatchEnd::Failed)
    {
        failure = true;
    }
    else if (watched.state != orch::ParticipantState::Shutdown)
    {
        failure = true;
        others.push_back(std::string(kControllerName) + ": ended in state " + state_text(watched.state));
    }
    return others;
}

std::vector<std::string> Simulation::SilKitRun::watch_without_controller(
    std::vector<std::optional<orch::ParticipantState>>& states, bool& failure)
{
    std::vector<std::string> others;
    std::vector<bool> ended(peers.size(), false);
    if (!options.autonomous_batch_start && !options.autonomous_late_join)
    {
        for (;;)
        {
            if (any_peer_failed())
            {
                failure = true;
                return others;
            }
            const auto next = std::find(ended.begin(), ended.end(), false);
            if (next == ended.end())
            {
                return others;
            }
            const auto i = static_cast<std::size_t>(next - ended.begin());
            states[i] = peers[i]->wait(kPoll);
            ended[i] = states[i].has_value();
        }
    }

    // A native AbortSimulation can finish this ECU while it is trying to
    // claim a cooperative stop. Judge the same final state whether we saw
    // it in the watch loop or after the claim was refused.
    const auto record_unclaimed_end = [&](std::size_t i) {
        const auto& rt = peers[i]->runtime();
        if (peers[i]->failed() || rt.has_failed() || states[i] == orch::ParticipantState::Error)
        {
            failure = true;
        }
        else if (rt.stop_requested())
        {
            failure = true;
            others.push_back(names[i] + ": stopped itself before the simulation ended");
        }
        else if (states[i] != orch::ParticipantState::Shutdown)
        {
            failure = true;
            others.push_back(names[i] + ": could not confirm shutdown (state " + state_text(states[i]) + ")");
        }
        else
        {
            ended[i] = true;
        }
    };
    const bool watch_stdin_eof = watch_cooperative_stop_stdin && detail::stdin_is_dedicated_pipe();
    const auto run_cooperative_shutdown = [&](std::string_view stop_reason, bool wait_first_step) {
        for (std::size_t j = 0; j < peers.size(); ++j)
        {
            if (ended[j])
            {
                continue;
            }
            ParticipantRuntime& peerRt = peers[j]->runtime();
            // Preserve step 0 when global Stop arrives right after pre-start hold release, without
            // repeating step 0 if it already ran or blocking indefinitely if initial sync stalled.
            if (wait_first_step && peerRt.uses_virtual_time() && peerRt.steps_completed() == 0)
            {
                static_cast<void>(peerRt.wait_until_finished(current_end_wait(), [this, &peerRt] {
                    return peerRt.steps_completed() > 0 || any_peer_failed() || any_peer_stop_requested()
                           || peerRt.state() == orch::ParticipantState::Aborting
                           || peerRt.peer_status(kControllerName).state == orch::ParticipantState::Error;
                }));
            }
            if (any_peer_failed())
            {
                failure = true;
                return;
            }
            if (!peerRt.try_claim_stop(stop_reason))
            {
                states[j] = peers[j]->wait(current_end_wait());
                record_unclaimed_end(j);
                if (failure)
                {
                    return;
                }
                continue;
            }
            peers[j]->stop(stop_reason);
            states[j] = peers[j]->wait(current_end_wait());
            ended[j] = true;
        }
    };

    for (auto& peer : peers)
    {
        peer->runtime().refresh_peer_statuses();
    }

    for (;;)
    {
        if (any_peer_failed())
        {
            failure = true;
            return others;
        }
        const auto next = std::find(ended.begin(), ended.end(), false);
        if (next == ended.end())
        {
            return others;
        }
        const auto i = static_cast<std::size_t>(next - ended.begin());
        ParticipantRuntime& rt = peers[i]->runtime();
        states[i] = rt.wait_until_finished(kPoll, [this, &rt] {
            if (any_peer_failed() || any_peer_stop_requested())
            {
                return true;
            }
            const auto cs = rt.peer_status(kControllerName).state;
            return cs.has_value() && *cs != orch::ParticipantState::Aborting && has_finished(PeerStatus{cs});
        });

        if (any_peer_failed())
        {
            failure = true;
            return others;
        }
        if (states[i].has_value())
        {
            record_unclaimed_end(i);
            if (failure)
            {
                return others;
            }
            continue;
        }

        auto ctrlState = rt.peer_status(kControllerName).state;
        if (options.autonomous_late_join && (!ctrlState.has_value() || !rt.is_peer_connected(kControllerName)))
        {
            rt.refresh_peer_statuses();
            ctrlState = rt.peer_status(kControllerName).state;
        }
        if (ctrlState == orch::ParticipantState::Error)
        {
            failure = true;
            others.push_back(std::string(kControllerName) + ": left the simulation abnormally (state Error)");
            return others;
        }
        if (ctrlState == orch::ParticipantState::Aborting)
        {
            // Preserve SIL Kit's native AbortSimulation path.
            continue;
        }
        if (is_controller_normal_end(ctrlState))
        {
            // Global normal end takes precedence over simultaneous stdin EOF.
            run_cooperative_shutdown("SimulationController ended", /*wait_first_step=*/!options.autonomous_late_join);
            return others;
        }
        // Voluntary stop request on any managed peer while Controller is still Running (e.g.
        // external SIGTERM via StopOnSignal or app-initiated request_stop): wait for it to finish
        // and classify as failure before checking cooperative stdin EOF.
        for (std::size_t j = 0; j < peers.size(); ++j)
        {
            if (!ended[j] && peers[j]->runtime().stop_requested())
            {
                // An autonomous late-join ECU paused before its first step has deferred
                // request_stop() waiting for step_entered_, which will not happen while paused.
                // Deliver stop immediately so SIGTERM / request_stop() exits promptly while
                // keeping stop_requested() true for exact failure / exit 130 classification.
                if (options.autonomous_late_join && !any_peer_failed() && peers[j]->runtime().uses_virtual_time()
                    && peers[j]->runtime().steps_completed() == 0)
                {
                    peers[j]->stop("voluntary stop");
                }
                states[j] = peers[j]->wait(current_end_wait());
                record_unclaimed_end(j);
                return others;
            }
        }
        if (watch_stdin_eof && detail::poll_stdin_pipe_eof())
        {
            if (options.autonomous_late_join)
            {
                rt.refresh_peer_statuses();
                const auto latest = rt.peer_status(kControllerName).state;
                if (latest == orch::ParticipantState::Error)
                {
                    failure = true;
                    others.push_back(std::string(kControllerName) + ": left the simulation abnormally (state Error)");
                    return others;
                }
                if (latest == orch::ParticipantState::Aborting)
                {
                    continue;
                }
                if (is_controller_normal_end(latest))
                {
                    run_cooperative_shutdown("SimulationController ended", /*wait_first_step=*/false);
                    return others;
                }
            }
            // Cooperative individual stop requested by closing the dedicated stdin pipe write-end.
            run_cooperative_shutdown("cooperative individual stop", /*wait_first_step=*/false);
            return others;
        }
    }
}

void Simulation::SilKitRun::wait_for_the_abort()
{
    // The controller elsewhere sees the failure as a participant in Error. So the failed ECUs
    // stay in Error and nobody is stopped until that controller has aborted the simulation (no
    // ECU of this process is Running, Paused or in Error any more), also when the failed ECU is
    // the only one of this process:
    // - Stopping a failed ECU takes it from Error to Shutdown at once; a controller that looks
    //   from time to time then sees a participant that left, not one that failed.
    // - Stopping an ECU that did not fail is an ordinary stop: once no ECU is in Error any more
    //   it ends the whole simulation (Coordinated), and the controller sees no failure at all.
    // A stop that someone asks for meanwhile (Peer::request_stop(), a signal in ecu_main()) is
    // not held back: it takes the ECU out of these states, which ends the wait.
    const auto in_the_simulation = [](const std::unique_ptr<Peer>& p) {
        const auto state = p->runtime().state();
        return state == orch::ParticipantState::Running || state == orch::ParticipantState::Paused
               || state == orch::ParticipantState::Error;
    };
    const auto deadline =
        std::chrono::steady_clock::now() + std::chrono::milliseconds(abort_wait_ms.load(std::memory_order_relaxed));
    for (const auto& p : peers)
    {
        while (true)
        {
            const std::uint64_t generation = p->runtime().peer_generation();
            if (!in_the_simulation(p) || std::chrono::steady_clock::now() >= deadline)
            {
                break;
            }
            p->runtime().wait_for_peer_change(generation, deadline);
        }
        if (std::chrono::steady_clock::now() >= deadline)
        {
            break;
        }
    }
}

namespace detail {

void set_abort_wait(std::chrono::milliseconds wait) noexcept
{
    abort_wait_ms.store(wait.count(), std::memory_order_relaxed);
}

std::chrono::milliseconds set_end_wait(std::chrono::milliseconds wait) noexcept
{
    return std::chrono::milliseconds(end_wait_ms.exchange(wait.count(), std::memory_order_relaxed));
}

bool cooperative_stop_stdin_from_environment() noexcept
{
    const char* const value = std::getenv(kCooperativeStopStdinVariable.data());
    return value != nullptr && std::string_view(value) == "1";
}

bool consume_cooperative_stop_stdin_from_environment() noexcept
{
    const char* const value = std::getenv(kCooperativeStopStdinVariable.data());
    if (value == nullptr)
    {
        return false;
    }
    const bool enabled = std::string_view(value) == "1";
#ifdef _WIN32
    static_cast<void>(_putenv_s(kCooperativeStopStdinVariable.data(), ""));
#else
    static_cast<void>(::unsetenv(kCooperativeStopStdinVariable.data()));
#endif
    return enabled;
}

ScopedCooperativeStopStdin::ScopedCooperativeStopStdin(bool enabled) noexcept :
  previous_(g_scoped_cooperative_stop_stdin)
{
    g_scoped_cooperative_stop_stdin = enabled;
}

ScopedCooperativeStopStdin::~ScopedCooperativeStopStdin()
{
    g_scoped_cooperative_stop_stdin = previous_;
}

bool stdin_is_dedicated_pipe() noexcept
{
#ifdef _WIN32
    const HANDLE handle = ::GetStdHandle(STD_INPUT_HANDLE);
    return handle != nullptr && handle != INVALID_HANDLE_VALUE && ::GetFileType(handle) == FILE_TYPE_PIPE;
#else
    struct stat st{};
    return ::fstat(STDIN_FILENO, &st) == 0 && S_ISFIFO(st.st_mode);
#endif
}

#ifndef _WIN32
bool poll_fd_pipe_eof(int fd) noexcept
{
    if (fd < 0)
    {
        return false;
    }
    struct stat st{};
    if (::fstat(fd, &st) != 0 || !S_ISFIFO(st.st_mode))
    {
        return false;
    }
    pollfd pfd{};
    pfd.fd = fd;
    pfd.events = POLLIN;
    pfd.revents = 0;
    const int rc = ::poll(&pfd, 1, 0);
    return classify_posix_poll_eof(rc, (pfd.revents & POLLHUP) != 0, (pfd.revents & POLLERR) != 0,
                                   (pfd.revents & POLLNVAL) != 0);
}
#endif

bool poll_stdin_pipe_eof() noexcept
{
#ifdef _WIN32
    const HANDLE handle = ::GetStdHandle(STD_INPUT_HANDLE);
    const bool is_pipe =
        handle != nullptr && handle != INVALID_HANDLE_VALUE && ::GetFileType(handle) == FILE_TYPE_PIPE;
    if (!is_pipe)
    {
        return false;
    }
    DWORD available = 0;
    const BOOL ok = ::PeekNamedPipe(handle, nullptr, 0, nullptr, &available, nullptr);
    const DWORD err = ok ? 0u : ::GetLastError();
    return classify_windows_pipe_peek(/*stdin_is_pipe=*/true, ok != 0, static_cast<std::uint32_t>(err));
#else
    return poll_fd_pipe_eof(STDIN_FILENO);
#endif
}

} // namespace detail

Simulation::Simulation() : local_(std::make_unique<LocalRun>()) {}

Simulation::Simulation(SilKitOptions silkit) : Simulation(std::optional<SilKitOptions>(std::move(silkit))) {}

Simulation::Simulation(std::optional<SilKitOptions> silkit)
{
    if (!silkit)
    {
        local_ = std::make_unique<LocalRun>();
        return;
    }
    SilKitOptions options = std::move(*silkit);
    silkit_ = std::make_unique<SilKitRun>();
    if (!options.controller && !options.other_participants.empty())
    {
        throw std::invalid_argument(std::string(kWho) + "other_participants need a controller of this process");
    }
    if (options.autonomous_batch_start && options.controller)
    {
        throw std::invalid_argument(std::string(kWho) +
                                    "autonomous_batch_start requires controller = false (an external controller)");
    }
    if (options.autonomous_late_join && options.controller)
    {
        throw std::invalid_argument(std::string(kWho) +
                                    "autonomous_late_join requires controller = false (an external controller)");
    }
    if (options.autonomous_batch_start && options.autonomous_late_join)
    {
        throw std::invalid_argument(std::string(kWho) +
                                    "autonomous_batch_start and autonomous_late_join exclude each other");
    }
    for (std::size_t i = 0; i < options.other_participants.size(); ++i)
    {
        const auto& name = options.other_participants[i];
        if (name.empty() || name == kControllerName
            || std::find(options.other_participants.begin(), options.other_participants.begin() + static_cast<std::ptrdiff_t>(i), name)
                   != options.other_participants.begin() + static_cast<std::ptrdiff_t>(i))
        {
            throw std::invalid_argument(std::string(kWho) + "other_participants: an empty, repeated or reserved name: " + name);
        }
    }
    silkit_->options = std::move(options);
    silkit_->watch_cooperative_stop_stdin =
        (silkit_->options.autonomous_batch_start || silkit_->options.autonomous_late_join)
        && !silkit_->options.controller && g_scoped_cooperative_stop_stdin;
    silkit_->uri = silkit_->options.registry_uri;
    if (silkit_->uri.empty())
    {
        silkit_->registry = SilKit::Vendor::Vector::CreateSilKitRegistry(
            SilKit::Config::ParticipantConfigurationFromString(std::string(default_registry_configuration())));
        silkit_->uri = silkit_->registry->StartListening("silkit://127.0.0.1:0");
    }
}

Simulation::~Simulation() = default;

void Simulation::require_usable() const
{
    if (abandoned_ == nullptr)
    {
        return;
    }
    std::string name;
    if (local_)
    {
        for (const auto& n : local_->can.ecu_names())
        {
            if (&local_->can.ecu(n) == abandoned_)
            {
                name = n;
            }
        }
    }
    else
    {
        for (std::size_t i = 0; i < silkit_->peers.size(); ++i)
        {
            if (static_cast<const Ecu*>(silkit_->peers[i].get()) == abandoned_)
            {
                name = silkit_->names[i];
            }
        }
    }
    throw std::logic_error(std::string(kWho) + "the application of the ECU " + name +
                           " threw from its constructor in add(); this Simulation cannot be used any more");
}

void Simulation::require_ecus(const char* what) const
{
    if (local_ ? local_->can.ecu_names().empty() : silkit_->peers.empty())
    {
        throw std::logic_error(std::string(kWho) + what + " without an ECU (add one with add_ecu() or add())");
    }
}

Ecu& Simulation::add_ecu(std::string name, SimDuration step)
{
    require_usable();
    if (local_)
    {
        // The same names as on SIL Kit, so that the same code runs on both.
        if (name == kControllerName)
        {
            throw std::invalid_argument(std::string(kWho) + "the name " + name + " is the controller's");
        }
        return local_->can.add_ecu(std::move(name), step);
    }
    auto& s = *silkit_;
    if (s.ran)
    {
        throw std::logic_error(std::string(kWho) + "add_ecu() after a run");
    }
    if (name.empty())
    {
        throw std::invalid_argument(std::string(kWho) + "empty name");
    }
    if (s.name_is_taken(name))
    {
        throw std::invalid_argument(std::string(kWho) + "the name " + name + " is used");
    }
    if (step <= SimDuration::zero())
    {
        throw std::invalid_argument(std::string(kWho) + "the step must be > 0");
    }
    PeerOptions o;
    o.participant = name;
    o.registry_uri = s.uri;
    o.participant_configuration = s.options.participant_configuration;
    o.network_names = s.options.network_names;
    if (const auto nodes = s.options.j1939_nodes.find(name); nodes != s.options.j1939_nodes.end())
    {
        o.j1939_nodes = nodes->second; // this ECU's only: see SilKitOptions::j1939_nodes
    }
    if (s.options.autonomous_batch_start)
    {
        o.lifecycle = LifecycleMode::Autonomous;
        o.wait_for_controller_ready = kControllerName;
    }
    else if (s.options.autonomous_late_join)
    {
        o.lifecycle = LifecycleMode::Autonomous;
        o.wait_for_controller_ready = std::nullopt;
    }
    else
    {
        o.lifecycle = LifecycleMode::Coordinated;
    }
    o.virtual_time = VirtualTimeOptions{step, std::nullopt, std::nullopt};
    // Cap the name retry budget at the start timeout. A timed-out join is accounted for separately.
    o.name_in_use_wait = std::min(o.name_in_use_wait, s.options.start_timeout);
    s.names.reserve(s.names.size() + 1);
    auto peer = std::make_unique<Peer>(std::move(o));
    // As on the local buses: a name is a CAN or a LIN network for all the ECUs of this process.
    detail::set_network_check(*peer, [run = &s, self = peer.get(), ecu = name](const std::string& network,
                                                                               NetworkKind kind,
                                                                               const std::string& call) {
        run->require_network_kind(*self, ecu, network, kind, call);
    });
    s.peers.push_back(std::move(peer));
    s.names.push_back(std::move(name));
    return *s.peers.back();
}

void Simulation::run_for(SimDuration duration)
{
    require_usable();
    if (duration <= SimDuration::zero())
    {
        throw std::invalid_argument(std::string(kWho) + "the duration must be > 0");
    }
    require_ecus("run_for()");
    if (local_)
    {
        try
        {
            local_->can.run_for(duration);
        }
        catch (...)
        {
            // A host that failed stays failed: a later run_for() reports it again. Every ECU of
            // the LocalBench, also those added through local().
            std::vector<std::string> failures;
            for (const auto& name : local_->can.ecu_names())
            {
                if (const auto& host = local_->can.host(name); host.failed())
                {
                    failures.push_back(name + ": " + host.error());
                }
            }
            if (failures.empty())
            {
                throw;
            }
            throw SimulationError(join(failures));
        }
        return;
    }
    auto& s = *silkit_;
    if (!s.options.controller)
    {
        throw std::logic_error(std::string(kWho) + "run_for() needs SilKitOptions::controller (use run())");
    }
    if (s.ran)
    {
        throw std::logic_error(std::string(kWho) + "a SIL Kit simulation runs once");
    }
    s.require_j1939_nodes();
    s.ran = true;
    s.run(duration);
    s.now = SimTime{} + duration;
}

void Simulation::run()
{
    require_usable();
    if (local_)
    {
        throw std::logic_error(std::string(kWho) + "run() is for SIL Kit (use run_for())");
    }
    auto& s = *silkit_;
    if (s.ran)
    {
        throw std::logic_error(std::string(kWho) + "a SIL Kit simulation runs once");
    }
    require_ecus("run()");
    s.require_j1939_nodes();
    s.ran = true;
    s.run(std::nullopt);
}

SimTime Simulation::now() const noexcept { return local_ ? local_->can.now() : silkit_->now; }

bool Simulation::is_local() const noexcept { return local_ != nullptr; }

LocalBench& Simulation::local()
{
    if (!local_)
    {
        throw std::logic_error(std::string(kWho) + "local() is for a simulation on local buses");
    }
    return local_->can;
}

Ecu& Simulation::ecu(std::string_view name)
{
    const auto names = local_ ? local_->can.ecu_names() : silkit_->names;
    for (std::size_t i = 0; i < names.size(); ++i)
    {
        if (names[i] == name)
        {
            return local_ ? local_->can.ecu(name) : static_cast<Ecu&>(*silkit_->peers[i]);
        }
    }
    std::string list;
    for (const auto& n : names)
    {
        list += (list.empty() ? "\"" : ", \"") + n + "\"";
    }
    throw std::out_of_range(std::string(kWho) + "ecu(\"" + std::string(name) + "\"): no ECU has that name. ECUs: "
                            + (list.empty() ? std::string("none (add one with add_ecu() or add())") : list));
}

Peer& Simulation::peer(std::string_view ecu)
{
    if (!silkit_)
    {
        throw std::logic_error(std::string(kWho) + "peer() is for a simulation on SIL Kit");
    }
    for (std::size_t i = 0; i < silkit_->names.size(); ++i)
    {
        if (silkit_->names[i] == ecu)
        {
            return *silkit_->peers[i];
        }
    }
    throw std::out_of_range(std::string(kWho) + "no ECU named " + std::string(ecu));
}

const std::string& Simulation::registry_uri() const
{
    if (!silkit_)
    {
        throw std::logic_error(std::string(kWho) + "registry_uri() is for a simulation on SIL Kit");
    }
    return silkit_->uri;
}

} // namespace vehicle_sil
