// SPDX-License-Identifier: MIT
#pragma once

#include "run_can_recorder.hpp"
#include "run_scenario.hpp"
#include "test_harness.hpp"
#include "../../libs/control_silkit/src/topics.hpp"
#include "vehicle_sil/control/wire.hpp"
#include "vehicle_sil/control_silkit/agent_transport.hpp"
#include "vehicle_sil/control_silkit/hub_transport.hpp"
#include "vehicle_sil/core/simulation_controller.hpp"

#include <silkit/services/orchestration/string_utils.hpp>
#include <silkit/services/pubsub/all.hpp>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <exception>
#include <functional>
#include <iomanip>
#include <memory>
#include <mutex>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

namespace vehicle_sil::runner::test::run_support {

inline bool wait_settled_pause(const SimulationController& controller, SimTime expected_now,
                               const std::function<void()>& pending = {})
{
    return vehicle_sil::unit::eventually(
        [&] {
            const TimeState s = controller.time_state();
            const bool settled = s.now == expected_now && s.settled_paused() && (!s.pause_target || *s.pause_target <= s.now);
            if (!settled && pending)
            {
                pending();
            }
            return settled;
        },
        vehicle_sil::test::scaled_timeout(std::chrono::seconds(15)));
}

/// One Body agent per registry. Observe the two publishers locally, without sending traffic or
/// treating delivery to a diagnostic subscriber as delivery to the remote handler.
class BodyStartup
{
    using Clock = std::chrono::steady_clock;
    using Kind = control::wire::Kind;

    struct Publications
    {
        std::mutex mutex;
        std::uint64_t session = 0;
        unsigned count = 0;
        long long first_us = -1;
        long long second_us = -1;
    };

    static long long elapsed(Clock::time_point origin)
    {
        return std::chrono::duration_cast<std::chrono::microseconds>(Clock::now() - origin).count();
    }

    void observe(ParticipantRuntime& runtime, const SilKit::Services::PubSub::PubSubSpec& spec, Kind kind,
                 const std::shared_ptr<Publications>& events)
    {
        runtime.participant().CreateDataSubscriber(
            "startup." + spec.Topic(), spec,
            [origin = origin_, events, kind](auto*, const SilKit::Services::PubSub::DataMessageEvent& event) {
                const auto msg = control::wire::addressed({event.data.data(), event.data.size()});
                if (!msg || msg->kind != kind)
                {
                    return;
                }
                const std::lock_guard lock(events->mutex);
                if (events->count == 0)
                {
                    events->session = msg->session;
                    events->first_us = elapsed(origin);
                }
                if (msg->session == events->session && ++events->count == 2)
                {
                    events->second_us = elapsed(origin);
                }
            });
    }

    const Clock::time_point origin_ = Clock::now();
    const char* id_;
    SimulationController& controller_;
    control_silkit::HubTransport& transport_;
    const std::shared_ptr<Publications> probes_ = std::make_shared<Publications>();
    const std::shared_ptr<Publications> answers_ = std::make_shared<Publications>();

public:
    BodyStartup(const char* id, SimulationController& controller, control_silkit::HubTransport& transport,
                ParticipantRuntime& body) : id_(id), controller_(controller), transport_(transport)
    {
        namespace topics = control_silkit::detail;
        observe(controller.runtime(), topics::command_spec(topics::command_group("Body")), Kind::Probe, probes_);
        observe(body, topics::spec(topics::kSubmittedTopic), Kind::Ready, answers_);
    }

    void start(const control_silkit::AgentTransport& agent, const std::vector<ParticipantRuntime*>& runtimes,
               detail::RunScenario& scenario, RunOutcome* static_outcome, detail::RunCanRecorder* can = nullptr)
    {
        using namespace std::chrono_literals;
        const auto timeout = vehicle_sil::test::scaled_timeout(30s);
        const auto started = Clock::now();
        const auto hello_by = elapsed(origin_);
        std::ostringstream incarnation;
        incarnation << std::hex << std::setfill('0') << std::setw(16) << agent.session();
        const auto expected = incarnation.str();
        std::atomic<const char*> stage{static_outcome ? "before-window" : "dynamic-start"};
        std::atomic<long long> window_us{-1}, ready_us{-1}, begin_us{-1}, settle_us{-1}, end_us{-1}, running_us{-1};
        std::atomic<long long> cancelled_us{-1};
        bool same_ready = false;
        std::mutex failure_mutex;
        std::exception_ptr first;

        const auto detail = [&]() noexcept {
            try
            {
                const auto link = transport_.link("Body");
                const bool same = link && link->incarnation == expected;
                std::fprintf(stderr, "startup us: Hello-published-by=%lld window=%lld ready-seen=%lld begin=%lld "
                                     "settle-wait=%lld begin-return=%lld commands=%llu\n",
                             hello_by, window_us.load(), ready_us.load(), begin_us.load(),
                             settle_us.load(), end_us.load(), static_cast<unsigned long long>(agent.stats().commands));
                {
                    const std::scoped_lock wire(probes_->mutex, answers_->mutex);
                    // A local Ready proves a Probe reached the agent. Absence proves neither loss
                    // nor which probe (if any) the answer was for.
                    const bool probe = probes_->session == agent.session();
                    const bool answer = answers_->session == agent.session();
                    std::fprintf(stderr, "startup Body: Hello-accepted=%d same=%d ready-applied=%d "
                                         "local Probe=%u@%lld,%lld Ready=%u@%lld,%lld us (-1 unobserved)\n",
                                 link && link->connection_id != 0, same, same && link->ready,
                                 probe ? probes_->count : 0, probe ? probes_->first_us : -1, probe ? probes_->second_us : -1,
                                 answer ? answers_->count : 0, answer ? answers_->first_us : -1,
                                 answer ? answers_->second_us : -1);
                }
                const auto state = [](const ParticipantRuntime& runtime) {
                    std::fprintf(stderr, "startup %s: %s steps=%llu now_ns=%lld\n", runtime.name().c_str(),
                                 SilKit::Services::Orchestration::to_string(runtime.state()).c_str(),
                                 static_cast<unsigned long long>(runtime.steps_completed()),
                                 static_cast<long long>(runtime.now().time_since_epoch().count()));
                };
                state(controller_.runtime());
                for (const auto* runtime : runtimes)
                {
                    state(*runtime);
                }
                std::fprintf(stderr, "startup controller-return-us=%lld step0=%d\n", running_us.load(),
                             controller_.time_state().stepped);
            }
            catch (...)
            {
                std::fprintf(stderr, "startup detail unavailable\n");
            }
            std::fflush(stderr);
        };

        // Capture before joining. start() may be waiting for the window while another participant
        // throws, so report the first observation without claiming an order of underlying failures.
        const auto failed = [&](const char* source) noexcept {
            const std::lock_guard lock(failure_mutex);
            const auto caught = elapsed(origin_);
            const auto point = stage.load();
            const auto error = std::current_exception();
            const bool primary = !first;
            if (primary)
            {
                first = error;
                int step0 = -1;
                try
                {
                    step0 = controller_.time_state().stepped;
                }
                catch (...)
                {
                    // The exception still has to be reported when the snapshot is unavailable.
                }
                std::fprintf(stderr, "FAIL startup %s %s %s step0=%d first-catch-us=%lld cancelled_us=%lld\n",
                             source, id_, point, step0, caught, cancelled_us.load());
                std::fflush(stderr);
            }
            try
            {
                std::rethrow_exception(error);
            }
            catch (const std::exception& e)
            {
                std::fprintf(stderr, "startup %s caught_us=%lld exception: %s\n", source, caught, e.what());
            }
            catch (...)
            {
                std::fprintf(stderr, "startup %s caught_us=%lld exception: unknown\n", source, caught);
            }
            std::fflush(stderr);
            if (primary)
            {
                detail();
            }
            return error;
        };

        if (static_outcome)
        {
            controller_.set_start_window([&](const StartWindow& window) {
                try
                {
                    stage = "wait-for-Body";
                    window_us = elapsed(origin_);
                    // No step traffic yet to repeat an unanswered probe. Respect both start limits.
                    const auto deadline = std::min(Clock::now() + vehicle_sil::test::scaled_timeout(10s),
                                                   std::min(started + timeout, window.deadline()));
                    // start() can already be unwinding and waiting for this callback. Let the
                    // original controller error reach its catch before treating cancellation as failure.
                    if (window.cancelled())
                    {
                        cancelled_us = elapsed(origin_);
                        return;
                    }
                    CHECK(Clock::now() < deadline);
                    const auto report = transport_.wait_for_hellos({"Body"}, deadline, [&] { return window.cancelled(); });
                    if (report.cancelled || window.cancelled())
                    {
                        cancelled_us = elapsed(origin_);
                        return;
                    }
                    CHECK(Clock::now() < deadline);
                    CHECK(report.connected == std::vector<std::string>{"Body"});
                    same_ready = report.links.size() == 1 && report.links.front().incarnation == expected;
                    ready_us = elapsed(origin_);
                    if (can)
                    {
                        stage = "CAN-recorder";
                        can->ring_begins(/*gated=*/true);
                        can->scenario_begins(/*gated=*/true);
                    }
                    stage = "scenario.begin";
                    begin_us = elapsed(origin_);
                    scenario.begin(transport_, [&] {
                        // The initial write can still be waiting for receipt when start() gives up.
                        if (settle_us < 0)
                        {
                            settle_us = elapsed(origin_);
                            stage = "settle-0ms";
                        }
                        if (window.cancelled())
                        {
                            cancelled_us = elapsed(origin_);
                            return true;
                        }
                        return false;
                    });
                    end_us = elapsed(origin_);
                    stage = "window-return";
                }
                catch (...)
                {
                    failed("window");
                    throw;
                }
            });
        }

        std::exception_ptr controller_error;
        std::vector<std::jthread> starters;
        try
        {
            for (auto* runtime : runtimes)
            {
                starters.emplace_back([&, runtime] {
                    try
                    {
                        runtime->start(timeout);
                    }
                    catch (...)
                    {
                        failed(runtime->name().c_str());
                    }
                });
            }
            controller_.start(timeout);
            running_us = elapsed(origin_);
        }
        catch (...)
        {
            controller_error = failed("controller");
        }
        starters.clear();

        // The enclosing CTest timeout can expire before an existing scaled wait. Take just one
        // snapshot from those predicates, without adding another wait or changing their decision.
        const auto progress_at = Clock::now() + vehicle_sil::test::scaled_timeout(10s);
        bool reported = false;
        const auto pending = [&] {
            if (!reported && Clock::now() >= progress_at)
            {
                reported = true;
                std::fprintf(stderr, "startup pending %s %s at_us=%lld\n", id_, stage.load(), elapsed(origin_));
                std::fflush(stderr);
                detail();
            }
        };
        if (!first && !static_outcome)
        {
            // Dynamic scenarios start the controller first. Keep the original post-start wait.
            stage = "dynamic-ready";
            try
            {
                CHECK(unit::eventually([&] {
                    const auto link = transport_.link("Body");
                    same_ready = link && link->incarnation == expected;
                    const bool ready = link && link->state == control_silkit::LinkState::Connected && link->ready;
                    if (!ready)
                    {
                        pending();
                    }
                    return ready;
                }, vehicle_sil::test::scaled_timeout(15s)));
                ready_us = elapsed(origin_);
            }
            catch (...)
            {
                failed("dynamic");
            }
        }
        // Running can precede step zero. Keep the first existing wait inside the diagnostic scope.
        if (!first)
        {
            try
            {
                if (static_outcome)
                {
                    CHECK(cancelled_us < 0);
                    stage = "scenario.start";
                    scenario.start(controller_, *static_outcome);
                    stage = "scenario-completion";

                    std::uint64_t gen = 0;
                    CHECK(vehicle_sil::unit::eventually(
                        [&] {
                            if (scenario.over())
                            {
                                return true;
                            }
                            pending();
                            (void)scenario.wait_for_completion(gen, 50ms);
                            return scenario.over();
                        },
                        vehicle_sil::test::scaled_timeout(20s)));
                }
                else
                {
                    stage = "scenario.start_dynamic";
                    scenario.start_dynamic(controller_, transport_);
                    stage = "initial-pause";
                    CHECK(wait_settled_pause(controller_, SimTime{}, pending));
                }
            }
            catch (...)
            {
                failed("scenario");
            }
        }
        if (first)
        {
            scenario.end();
            controller_.stop("start failed");
            for (auto* runtime : runtimes)
            {
                runtime->stop("start failed");
            }
            if (controller_error && cancelled_us >= 0)
            {
                std::fprintf(stderr, "startup rethrow controller after window cancellation at_us=%lld "
                                     "(throw order unknown)\n", cancelled_us.load());
                std::rethrow_exception(controller_error);
            }
            std::rethrow_exception(first);
        }
        const std::scoped_lock wire(probes_->mutex, answers_->mutex);
        if (same_ready && probes_->session == agent.session() && probes_->count > 1)
        {
            const bool same_answer = answers_->session == agent.session();
            std::printf("startup rechecked %s probe_us=%lld,%lld ready_us=%lld seen_us=%lld counts=%u,%u\n", id_,
                        probes_->first_us, probes_->second_us, same_answer ? answers_->first_us : -1, ready_us.load(),
                        probes_->count, same_answer ? answers_->count : 0);
        }
    }
};

} // namespace vehicle_sil::runner::test::run_support
