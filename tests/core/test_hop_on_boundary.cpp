// SPDX-License-Identifier: MIT
//
// Vehicle-level regression tests for SIL Kit hop-on synchronization at the 1-period boundary
// (patches/sil-kit/0011-orchestration-resolve-hop-on-before-announcing-the-f.patch).
#include "silkit_test_util.hpp"
#include "test_harness.hpp"

#include "vehicle_sil/core/participant_runtime.hpp"
#include "vehicle_sil/core/simulation_controller.hpp"

#include <silkit/services/can/ICanController.hpp>
#include <silkit/services/can/all.hpp>

#include <atomic>
#include <chrono>
#include <cstdint>
#include <exception>
#include <memory>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

namespace {

using namespace std::chrono_literals;
using namespace vehicle_sil;
using vehicle_sil::test::scaled_timeout;
using vehicle_sil::unit::coordinated_options;
using vehicle_sil::unit::eventually;
using vehicle_sil::unit::InProcessRegistry;
namespace can = SilKit::Services::Can;
namespace orch = SilKit::Services::Orchestration;

constexpr std::uint32_t kProbeCanId = 0x303u;

struct ObservedCanFrame
{
    std::chrono::nanoseconds timestamp{};
    std::chrono::nanoseconds receiver_now{};
    std::uint8_t value = 0;
};

struct ObservedStep
{
    std::chrono::nanoseconds callback_now{};
    std::chrono::nanoseconds runtime_now{};
};

ParticipantRuntimeOptions autonomous_options(std::string name, std::string uri, SimDuration step,
                                             std::string config = "{}")
{
    ParticipantRuntimeOptions o;
    o.participant_name = std::move(name);
    o.registry_uri = std::move(uri);
    o.lifecycle_mode = LifecycleMode::Autonomous;
    o.virtual_time = VirtualTimeOptions{step, std::nullopt};
    o.participant_configuration = std::move(config);
    return o;
}

ParticipantRuntimeOptions autonomous_batch_options(std::string name, std::string uri, SimDuration step)
{
    auto o = autonomous_options(std::move(name), std::move(uri), step);
    o.wait_for_controller_ready = "SimulationController";
    return o;
}

/// Unsynchronized participant that satisfies SimulationController's non-empty required_participants
/// invariant without joining virtual-time synchronization (so SimulationController is the sole
/// time-synchronized peer when testing the "without X" cases).
class UnsynchronizedAnchor
{
public:
    explicit UnsynchronizedAnchor(const std::string& uri)
    {
        ParticipantRuntimeOptions o;
        o.participant_name = "Anchor";
        o.registry_uri = uri;
        o.lifecycle_mode = LifecycleMode::Autonomous;
        o.virtual_time = std::nullopt;
        runtime_ = std::make_unique<ParticipantRuntime>(std::move(o));
        runtime_->start(scaled_timeout(60s));
    }

    ~UnsynchronizedAnchor()
    {
        if (runtime_)
        {
            runtime_->stop("done");
        }
    }

private:
    std::unique_ptr<ParticipantRuntime> runtime_;
};

struct CanReceiver
{
    can::ICanController* controller = nullptr;
    std::optional<SilKit::Services::HandlerId> handler_id;
    mutable std::mutex mutex;
    std::vector<ObservedCanFrame> frames;

    CanReceiver(ParticipantRuntime& runtime, const std::string& controller_name, const std::string& network_name)
    {
        controller = runtime.participant().CreateCanController(controller_name, network_name);
        runtime.add_communication_ready_handler([ctrl = controller] { ctrl->Start(); });
        handler_id = controller->AddFrameHandler(
            [this, &runtime](can::ICanController*, const can::CanFrameEvent& event) {
                if (event.frame.canId != kProbeCanId || event.frame.dataField.empty())
                {
                    return;
                }
                const std::lock_guard lock(mutex);
                frames.push_back(ObservedCanFrame{
                    .timestamp = event.timestamp,
                    .receiver_now = runtime.now().time_since_epoch(),
                    .value = event.frame.dataField[0],
                });
            },
            static_cast<SilKit::Services::DirectionMask>(SilKit::Services::TransmitDirection::RX));
    }

    ~CanReceiver()
    {
        if (controller && handler_id)
        {
            try
            {
                controller->RemoveFrameHandler(*handler_id);
            }
            catch (...)
            {
                // Best-effort cleanup during unwinding.
            }
        }
    }

    [[nodiscard]] std::vector<ObservedCanFrame> snapshot() const
    {
        const std::lock_guard lock(mutex);
        return frames;
    }
};

void send_probe_frame(can::ICanController* controller, std::uint8_t value)
{
    can::CanFrame frame{};
    frame.canId = kProbeCanId;
    frame.dlc = 1;
    frame.dataField = SilKit::Util::Span<const std::uint8_t>(&value, 1);
    controller->SendFrame(frame);
}

void run_single_join_can_case(SimDuration hold_at, bool with_existing_x)
{
    const InProcessRegistry registry;
    std::unique_ptr<UnsynchronizedAnchor> anchor;
    SimulationControllerOptions c;
    c.registry_uri = registry.uri;
    c.time_control = TimeControlOptions{.step = 5ms, .start_paused = (hold_at == 0ms)};
    c.autonomous_participants = true;
    if (with_existing_x)
    {
        c.required_participants = {"X"};
    }
    else
    {
        anchor = std::make_unique<UnsynchronizedAnchor>(registry.uri);
        c.required_participants = {"Anchor"};
    }
    SimulationController controller(c);
    if (hold_at > 0ms)
    {
        controller.pause_at(SimTime{hold_at});
    }
    CanReceiver rx(controller.runtime(), "CanC", "CAN1");

    std::unique_ptr<ParticipantRuntime> x;
    std::exception_ptr x_start_error;
    std::thread start_x;
    if (with_existing_x)
    {
        x = std::make_unique<ParticipantRuntime>(autonomous_batch_options("X", registry.uri, 5ms));
        x->set_step_handler([](SimTime, SimDuration) {});
        start_x = std::thread([&] {
            try
            {
                x->start(scaled_timeout(60s), [&] { return x->stop_requested() ? std::string("cleanup") : std::string(); });
            }
            catch (...)
            {
                x_start_error = std::current_exception();
            }
        });
    }

    try
    {
        controller.start(scaled_timeout(60s));
    }
    catch (...)
    {
        if (x)
        {
            x->request_stop("cleanup");
        }
        if (start_x.joinable())
        {
            start_x.join();
        }
        throw;
    }
    if (start_x.joinable())
    {
        start_x.join();
    }
    if (x_start_error)
    {
        std::rethrow_exception(x_start_error);
    }

    CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{hold_at}));
    if (x)
    {
        // Wait until X has completed its step at hold_at and therefore proposed hold_at + 5 ms.
        const std::uint64_t expected_x_steps = static_cast<std::uint64_t>(hold_at / 5ms) + 1u;
        CHECK(eventually([&] { return x->steps_completed() >= expected_x_steps; }, 30s));
    }

    // Callback state must outlive ParticipantRuntime so ~ParticipantRuntime() stops SIL Kit before destruction.
    std::mutex steps_mutex;
    std::vector<ObservedStep> b_steps;
    std::uint8_t accum = 0;
    ParticipantRuntime b(autonomous_options("B", registry.uri, 5ms));
    can::ICanController* can_b = b.participant().CreateCanController("CanB", "CAN1");
    b.add_communication_ready_handler([can_b] { can_b->Start(); });

    b.set_step_handler([&, can_b](SimTime now, SimDuration) {
        accum = static_cast<std::uint8_t>(accum + 11u);
        send_probe_frame(can_b, accum);
        const std::lock_guard lock(steps_mutex);
        b_steps.push_back(ObservedStep{
            .callback_now = now.time_since_epoch(),
            .runtime_now = b.now().time_since_epoch(),
        });
    });

    b.start(scaled_timeout(60s));

    CHECK(eventually([&] {
        const std::lock_guard lock(steps_mutex);
        return !b_steps.empty();
    }, 30s));
    CHECK(eventually([&] { return !rx.snapshot().empty(); }, 30s));

    {
        const std::lock_guard lock(steps_mutex);
        CHECK_EQ(b_steps[0].callback_now.count(), hold_at.count());
        CHECK_EQ(b_steps[0].runtime_now.count(), hold_at.count());
    }
    {
        const auto frames = rx.snapshot();
        CHECK_EQ(frames[0].timestamp.count(), hold_at.count());
        CHECK(frames[0].timestamp >= frames[0].receiver_now);
        CHECK_EQ(frames[0].value, 11u);
    }

    // Advance one more 5 ms period and verify the second step and CAN payload.
    const SimDuration next_at = hold_at + 5ms;
    controller.run_until(SimTime{next_at});
    CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{next_at}));
    CHECK(eventually([&] {
        const std::lock_guard lock(steps_mutex);
        return b_steps.size() >= 2u;
    }, 30s));
    CHECK(eventually([&] { return rx.snapshot().size() >= 2u; }, 30s));

    {
        const std::lock_guard lock(steps_mutex);
        CHECK_EQ(b_steps[1].callback_now.count(), next_at.count());
        CHECK_EQ(b_steps[1].runtime_now.count(), next_at.count());
    }
    {
        const auto frames = rx.snapshot();
        CHECK_EQ(frames[1].timestamp.count(), next_at.count());
        CHECK(frames[1].timestamp >= frames[1].receiver_now);
        CHECK_EQ(frames[1].value, 22u);
    }

    b.stop("done");
    if (x)
    {
        x->stop("done");
    }
    controller.stop("done");
}

} // namespace

TEST_CASE(hop_on_boundary_one_period_without_x_and_can_timestamp)
{
    run_single_join_can_case(5ms, false);
}

TEST_CASE(hop_on_boundary_one_period_with_existing_peer_x_proposing_10ms)
{
    run_single_join_can_case(5ms, true);
}

TEST_CASE(hop_on_boundary_non_regression_for_zero_ten_and_forty_ms)
{
    for (const SimDuration hold_at : {0ms, 10ms, 40ms})
    {
        for (const bool with_existing_x : {false, true})
        {
            run_single_join_can_case(hold_at, with_existing_x);
        }
    }
}

TEST_CASE(hop_on_boundary_two_joiners_both_orders_and_latecomer_resend)
{
    // C holds 5 ms. Two joining autonomous peers B (5 ms) and D (10 ms) discover each other before
    // announcing. Release their proposals in both orders:
    // 1. After the first joiner enters Running, it must not execute while the second peer has not
    //    advertised.
    // 2. C then leaves so only the unexecuted first joiner holds the 5 ms proposal.
    // 3. Latecomer E joins and discovers the unexecuted first joiner; the first joiner resends 5 ms
    //    and none of the three executes until the second joiner releases.
    // 4. Once the second joiner releases, B, D, and E all execute their first step at 5 ms and
    //    subsequent steps on their own periods (B/E: 10 ms, 15 ms; D: 15 ms).
    for (const bool release_b_first : {true, false})
    {
        const InProcessRegistry registry;
        UnsynchronizedAnchor anchor(registry.uri);
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"Anchor"};
        c.time_control = TimeControlOptions{.step = 5ms, .start_paused = false};
        c.autonomous_participants = true;
        auto controller = std::make_unique<SimulationController>(c);
        controller->pause_at(SimTime{5ms});
        controller->start(scaled_timeout(60s));
        CHECK(controller->wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{5ms}));

        // Callback state must outlive b, d, and e so ~ParticipantRuntime() stops SIL Kit before destruction.
        std::atomic<bool> b_ready{false};
        std::atomic<bool> d_ready{false};
        std::mutex steps_mutex;
        std::vector<std::int64_t> times_b;
        std::vector<std::int64_t> times_d;
        std::vector<std::int64_t> times_e;

        ParticipantRuntime b(autonomous_options("B", registry.uri, 5ms));
        ParticipantRuntime d(autonomous_options("D", registry.uri, 10ms));
        b.set_communication_ready_handler_async([&] { b_ready.store(true, std::memory_order_release); });
        d.set_communication_ready_handler_async([&] { d_ready.store(true, std::memory_order_release); });

        b.set_step_handler([&](SimTime now, SimDuration) {
            const std::lock_guard lock(steps_mutex);
            times_b.push_back(std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count());
        });
        d.set_step_handler([&](SimTime now, SimDuration) {
            const std::lock_guard lock(steps_mutex);
            times_d.push_back(std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count());
        });

        std::exception_ptr b_start_error;
        std::exception_ptr d_start_error;
        std::thread start_b([&] {
            try
            {
                b.start(scaled_timeout(60s));
            }
            catch (...)
            {
                b_start_error = std::current_exception();
            }
        });
        std::thread start_d([&] {
            try
            {
                d.start(scaled_timeout(60s));
            }
            catch (...)
            {
                d_start_error = std::current_exception();
            }
        });
        struct JoinGuard
        {
            ParticipantRuntime& b;
            ParticipantRuntime& d;
            std::thread& tb;
            std::thread& td;
            ~JoinGuard()
            {
                b.complete_communication_ready();
                d.complete_communication_ready();
                b.request_stop("cleanup");
                d.request_stop("cleanup");
                if (tb.joinable())
                {
                    tb.join();
                }
                if (td.joinable())
                {
                    td.join();
                }
            }
        } const join_guard{b, d, start_b, start_d};

        CHECK(eventually([&] { return b_ready.load(std::memory_order_acquire) && d_ready.load(std::memory_order_acquire); },
                         30s));
        // Ensure mutual discovery before releasing either peer.
        CHECK(b.wait_for_peer("D",
                              [](const PeerStatus& s) {
                                  return s.state == orch::ParticipantState::CommunicationInitialized;
                              },
                              scaled_timeout(30s)));
        CHECK(d.wait_for_peer("B",
                              [](const PeerStatus& s) {
                                  return s.state == orch::ParticipantState::CommunicationInitialized;
                              },
                              scaled_timeout(30s)));

        ParticipantRuntime* first = release_b_first ? &b : &d;
        ParticipantRuntime* second = release_b_first ? &d : &b;
        std::thread& first_thread = release_b_first ? start_b : start_d;
        std::thread& second_thread = release_b_first ? start_d : start_b;
        std::exception_ptr& first_error = release_b_first ? b_start_error : d_start_error;
        std::exception_ptr& second_error = release_b_first ? d_start_error : b_start_error;

        CHECK(first->complete_communication_ready());
        first_thread.join();
        if (first_error)
        {
            std::rethrow_exception(first_error);
        }
        CHECK(controller->runtime().wait_for_peer(first->name(), is_running, scaled_timeout(30s)));
        CHECK_EQ(first->steps_completed(), 0u);

        // Disconnect C completely so it leaves time sync and only the announced-but-unexecuted
        // `first` holds the 5 ms proposal when E joins.
        controller->stop("leave before E joins");
        CHECK(controller->wait_until_finished(scaled_timeout(30s)) == std::optional(orch::ParticipantState::Shutdown));
        CHECK(first->wait_for_peer("SimulationController", has_finished, scaled_timeout(30s)));
        controller.reset();
        CHECK_EQ(first->steps_completed(), 0u);

        // Latecomer E joins while `first` has announced 5 ms but has not yet executed any step.
        // Hold E at 5 ms, then at 15 ms, so the remaining peers advance in lockstep to 15 ms.
        std::atomic<std::int64_t> hold_limit_ms{5};
        std::atomic<std::int64_t> e_holding_ms{-1};
        ParticipantRuntime e(autonomous_options("E", registry.uri, 5ms));
        e.set_step_handler([&](SimTime now, SimDuration) {
            const std::lock_guard lock(steps_mutex);
            times_e.push_back(std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count());
        });
        e.set_step_hold([&](SimTime now, SimDuration) {
            const auto now_ms = std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count();
            if (now_ms >= hold_limit_ms.load(std::memory_order_acquire))
            {
                e_holding_ms.store(now_ms, std::memory_order_release);
                return true;
            }
            return false;
        });
        e.start(scaled_timeout(60s));
        CHECK(first->wait_for_peer("E", is_running, scaled_timeout(30s)));
        CHECK_EQ(first->steps_completed(), 0u);
        CHECK_EQ(e.steps_completed(), 0u);

        // Release `second`: all three must execute their first step at 5 ms.
        CHECK(second->complete_communication_ready());
        second_thread.join();
        if (second_error)
        {
            std::rethrow_exception(second_error);
        }

        CHECK(eventually([&] {
            const std::lock_guard lock(steps_mutex);
            return !times_b.empty() && !times_d.empty() && !times_e.empty() &&
                   e_holding_ms.load(std::memory_order_acquire) == 5;
        }, 30s));
        {
            const std::lock_guard lock(steps_mutex);
            CHECK_EQ(times_b[0], 5);
            CHECK_EQ(times_d[0], 5);
            CHECK_EQ(times_e[0], 5);
        }

        // Advance to 15 ms and verify subsequent steps follow each peer's period.
        hold_limit_ms.store(15, std::memory_order_release);
        e.release_step();
        CHECK(eventually([&] {
            const std::lock_guard lock(steps_mutex);
            return times_b.size() >= 3u && times_d.size() >= 2u && times_e.size() >= 3u;
        }, 30s));
        {
            const std::lock_guard lock(steps_mutex);
            CHECK_EQ(times_b[0], 5);
            CHECK_EQ(times_b[1], 10);
            CHECK_EQ(times_b[2], 15);
            CHECK_EQ(times_d[0], 5);
            CHECK_EQ(times_d[1], 15);
            CHECK_EQ(times_e[0], 5);
            CHECK_EQ(times_e[1], 10);
            CHECK_EQ(times_e[2], 15);
        }

        e.stop("done");
        d.stop("done");
        b.stop("done");
    }
}

TEST_CASE(hop_on_boundary_coordinated_join_aborts_and_wall_clock_coupled_hop_on_succeeds)
{
    // 1. Coordinated positive-time join at 1 period (5 ms) is rejected before executing any step.
    {
        const InProcessRegistry registry;
        std::atomic<bool> a_at_5ms{false};
        ParticipantRuntime a(autonomous_options("A", registry.uri, 5ms));
        a.set_step_handler([&](SimTime now, SimDuration) {
            if (now >= SimTime{5ms})
            {
                a_at_5ms.store(true, std::memory_order_release);
            }
        });
        a.set_step_hold([](SimTime now, SimDuration) { return now >= SimTime{5ms}; });
        a.start(scaled_timeout(60s));
        CHECK(eventually([&] { return a_at_5ms.load(std::memory_order_acquire); }, 30s));

        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"CoordPeer"};
        c.time_control = TimeControlOptions{.step = 5ms, .start_paused = false};
        SimulationController controller(c);

        std::atomic<int> coord_steps{0};
        ParticipantRuntime coord(coordinated_options("CoordPeer", registry.uri, VirtualTimeOptions{5ms}));
        coord.set_step_handler([&](SimTime, SimDuration) { ++coord_steps; });

        std::exception_ptr coord_unexpected_error;
        std::thread start_coord([&] {
            try
            {
                coord.start(scaled_timeout(30s));
            }
            catch (const std::exception&)
            {
                // Coordinated join at 1 period is expected to abort during startup.
            }
            catch (...)
            {
                coord_unexpected_error = std::current_exception();
            }
        });
        try
        {
            controller.start(scaled_timeout(30s));
        }
        catch (const std::exception&)
        {
            // Coordinated join at 1 period is expected to abort during startup.
        }
        catch (...)
        {
            coord.request_stop("cleanup");
            if (start_coord.joinable())
            {
                start_coord.join();
            }
            throw;
        }
        start_coord.join();
        if (coord_unexpected_error)
        {
            std::rethrow_exception(coord_unexpected_error);
        }

        CHECK(coord.wait_until_finished(scaled_timeout(30s)) == std::optional(orch::ParticipantState::Shutdown));
        CHECK(controller.wait_until_finished(scaled_timeout(30s)) == std::optional(orch::ParticipantState::Shutdown));
        CHECK_EQ(coord_steps.load(), 0);
        CHECK_EQ(coord.steps_completed(), 0u);
        CHECK_EQ(controller.runtime().steps_completed(), 0u);

        coord.stop("cleanup");
        controller.stop("cleanup");
        a.stop("cleanup");
    }

    // 2. Wall-clock coupled autonomous participant hops on at 5 ms without deadlocking.
    {
        const InProcessRegistry registry;
        UnsynchronizedAnchor anchor(registry.uri);
        SimulationControllerOptions c;
        c.registry_uri = registry.uri;
        c.required_participants = {"Anchor"};
        c.time_control = TimeControlOptions{.step = 5ms, .start_paused = false};
        c.autonomous_participants = true;
        SimulationController controller(c);
        controller.pause_at(SimTime{5ms});
        controller.start(scaled_timeout(60s));
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{5ms}));

        const std::string wall_clock_cfg = R"({"Experimental": {"TimeSynchronization": {"AnimationFactor": 1.0}}})";
        std::mutex steps_mutex;
        std::vector<ObservedStep> b_steps;
        ParticipantRuntime b(autonomous_options("WallClockB", registry.uri, 5ms, wall_clock_cfg));
        b.set_step_handler([&](SimTime now, SimDuration) {
            const std::lock_guard lock(steps_mutex);
            b_steps.push_back(ObservedStep{
                .callback_now = now.time_since_epoch(),
                .runtime_now = b.now().time_since_epoch(),
            });
        });

        b.start(scaled_timeout(60s));
        CHECK(eventually([&] {
            const std::lock_guard lock(steps_mutex);
            return !b_steps.empty();
        }, 30s));
        {
            const std::lock_guard lock(steps_mutex);
            CHECK_EQ(b_steps[0].callback_now.count(), std::chrono::nanoseconds(5ms).count());
            CHECK_EQ(b_steps[0].runtime_now.count(), std::chrono::nanoseconds(5ms).count());
        }

        controller.run_until(SimTime{10ms});
        CHECK(controller.wait_until_paused(scaled_timeout(30s)) == std::optional(SimTime{10ms}));
        CHECK(eventually([&] {
            const std::lock_guard lock(steps_mutex);
            return b_steps.size() >= 2u;
        }, 30s));
        {
            const std::lock_guard lock(steps_mutex);
            CHECK_EQ(b_steps[1].callback_now.count(), std::chrono::nanoseconds(10ms).count());
            CHECK_EQ(b_steps[1].runtime_now.count(), std::chrono::nanoseconds(10ms).count());
        }

        b.stop("done");
        controller.stop("done");
    }
}
