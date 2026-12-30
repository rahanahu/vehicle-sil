// SPDX-License-Identifier: MIT
//
// vehicle_sil::control_silkit with real SIL Kit participants (in-process registry): ECUs
// (vehicle_sil::Peer with an AgentTransport) and a SimulationController with a time gate whose
// participant carries the hub's end (HubTransport).
#include "silkit_test_util.hpp"
#include "test_harness.hpp"

#include "command_admission.hpp"
#include "topics.hpp"

#include "vehicle_sil/control/hub.hpp"
#include "vehicle_sil/control/wire.hpp"
#include "vehicle_sil/control_silkit/agent_transport.hpp"
#include "vehicle_sil/control_silkit/hub_transport.hpp"
#include "vehicle_sil/core/simulation_controller.hpp"
#include "vehicle_sil/peer/peer.hpp"

#include <silkit/services/orchestration/all.hpp>
#include <silkit/services/pubsub/all.hpp>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdint>
#include <functional>
#include <limits>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <random>
#include <set>
#include <span>
#include <stdexcept>
#include <stop_token>
#include <string>
#include <thread>
#include <utility>
#include <vector>

namespace {

using namespace std::chrono_literals;
using vehicle_sil::test::scaled_timeout;
using namespace vehicle_sil;
using namespace vehicle_sil::control;
using vehicle_sil::control_silkit::AgentTransport;
using vehicle_sil::control_silkit::AgentTransportOptions;
using vehicle_sil::control_silkit::HelloReport;
using vehicle_sil::control_silkit::HubTransport;
using vehicle_sil::control_silkit::LinkState;
using vehicle_sil::unit::eventually;
using vehicle_sil::unit::InProcessRegistry;
using vehicle_sil::unit::throws;
using vehicle_sil::unit::throws_with;
namespace orch = SilKit::Services::Orchestration;
namespace pubsub = SilKit::Services::PubSub;
namespace topics = vehicle_sil::control_silkit::detail;
using Wall = std::chrono::steady_clock;

SimTime at(SimDuration d)
{
    return SimTime{} + d;
}

/// The start of the first step of size `step` at or after `t`.
SimTime first_step_at_or_after(SimTime t, SimDuration step)
{
    const auto n = (t.time_since_epoch() + step - SimDuration{1}) / step;
    return SimTime{} + step * n;
}

/// The value of the variable `name` of `peer` in `snapshot` (a sample of it the hub gave).
std::optional<Value> value_in(const Hub& hub, const std::string& peer, const std::shared_ptr<const Snapshot>& snapshot,
                              const std::string& name)
{
    if (!snapshot)
    {
        return std::nullopt;
    }
    for (const auto& info : hub.peers())
    {
        if (info.participant != peer)
        {
            continue;
        }
        for (std::size_t i = 0; i < info.schema.size() && i < snapshot->values.size(); ++i)
        {
            if (info.schema[i].name == name)
            {
                return snapshot->values[i];
            }
        }
    }
    return std::nullopt;
}

/// The value of the variable `name` of `peer` in the hub's latest sample.
std::optional<Value> hub_value(const Hub& hub, const std::string& peer, const std::string& name)
{
    return value_in(hub, peer, hub.latest(peer), name);
}

struct EcuOptions
{
    SimDuration step = 1ms;
    SimDuration sample_period = SimDuration::zero(); ///< every step
    bool transport = true;
    bool virtual_time = true;
    std::size_t extra_outputs = 0;
    std::size_t max_message_bytes = wire::kMaxMessageBytes;
    /// The application throws in its step at this time.
    std::optional<SimTime> fail_at{};
    /// AgentTransportOptions::last_word_wait. A test that checks what the hub has right after the
    /// ECU ended gives it plenty: with a hub that answers, the wait ends with the answer.
    std::chrono::milliseconds last_word_wait = AgentTransportOptions{}.last_word_wait;
    /// "cmd" reports its availability (Unknown at first), and the application makes it Inactive
    /// in this step (counted from 1) and every one after it.
    std::optional<std::int64_t> inactive_from_step{};
};

/// An ECU with the inputs `cmd` and `timed`, the parameter `gain` and the output `steps` (the
/// number of its steps so far, counted before the agent samples: in a sample taken every step it
/// is the sample's sequence number). The application records what it sees in each step.
struct TestEcu
{
    std::string name;
    EcuOptions options;
    std::int64_t cmd = 0;
    std::int64_t timed = 0;
    std::int64_t gain = 0;
    std::int64_t steps = 0;
    std::vector<std::int64_t> extra;
    std::atomic<std::int64_t> gain_at_step0{std::numeric_limits<std::int64_t>::min()};
    std::atomic<bool> made_inactive{false}; ///< with EcuOptions::inactive_from_step: after that step
    std::mutex mutex;
    std::vector<std::pair<SimTime, std::int64_t>> timed_seen; ///< guarded by mutex: (step, `timed` as the application saw it)
    std::unique_ptr<Peer> peer;
    std::unique_ptr<AgentTransport> transport;

    TestEcu(std::string ecu_name, const std::string& uri, EcuOptions ecu_options = {}) :
      name(std::move(ecu_name)), options(ecu_options)
    {
        PeerOptions o;
        o.participant = name;
        o.registry_uri = uri;
        if (options.virtual_time)
        {
            o.lifecycle = LifecycleMode::Coordinated;
            o.virtual_time = VirtualTimeOptions{options.step, std::nullopt, std::nullopt};
        }
        else
        {
            o.lifecycle = LifecycleMode::Autonomous;
            o.virtual_time = std::nullopt;
            o.max_idle = 1ms;
        }
        o.monitor = false;
        // A process started anew under the name of one that has just gone: the peer waits while the
        // registry still holds the name (on a slow machine that takes a while).
        o.name_in_use_wait = 30s;
        peer = std::make_unique<Peer>(o);
        AgentOptions agent;
        agent.sample_period = options.sample_period;
        peer->set_agent_options(agent);
        VariableOptions reports;
        if (options.inactive_from_step)
        {
            reports.availability = Availability::Unknown;
        }
        peer->input("cmd", &cmd, reports);
        peer->input("timed", &timed);
        VariableOptions parameter;
        parameter.parameter = true;
        peer->input("gain", &gain, parameter);
        peer->output("steps", &steps);
        extra.resize(options.extra_outputs);
        for (std::size_t i = 0; i < extra.size(); ++i)
        {
            extra[i] = static_cast<std::int64_t>(i) * 3;
            peer->output("extra." + std::to_string(i), &extra[i]);
        }
        peer->on_step([this](SimTime now) {
            if (options.fail_at && now >= *options.fail_at)
            {
                throw std::runtime_error("the test ECU fails here");
            }
            ++steps;
            if (options.inactive_from_step && steps >= *options.inactive_from_step)
            {
                peer->set_availability("cmd", Availability::Inactive); // the same state again changes nothing
                made_inactive.store(true);
            }
            if (now == SimTime{})
            {
                gain_at_step0.store(gain);
            }
            const std::lock_guard lock(mutex);
            timed_seen.emplace_back(now, timed);
        });
        if (options.transport)
        {
            AgentTransportOptions t;
            t.max_message_bytes = options.max_message_bytes;
            t.step = options.virtual_time ? options.step : SimDuration::zero();
            t.last_word_wait = options.last_word_wait;
            transport = std::make_unique<AgentTransport>(peer->agent(), peer->runtime(), t);
        }
    }

    /// As an ECU's process ends: the steps stop, the transport says its last word (and waits for
    /// the hub's answer), and the participant goes right after it.
    ~TestEcu() { end(); }

    void end()
    {
        if (peer)
        {
            peer->stop("the test ECU ends");
        }
        transport.reset();
        peer.reset();
    }

    [[nodiscard]] std::optional<std::int64_t> timed_at(SimTime step)
    {
        const std::lock_guard lock(mutex);
        for (const auto& [time, value] : timed_seen)
        {
            if (time == step)
            {
                return value;
            }
        }
        return std::nullopt;
    }
};

/// The hub's side: a hub, a controller with a time gate, and the hub's transport on the
/// controller's participant.
struct HubSide
{
    Hub hub{HubOptions{4096, std::uint64_t{1000}}};
    std::unique_ptr<SimulationController> controller;
    std::unique_ptr<HubTransport> transport;

    HubSide(const std::string& uri, std::vector<std::string> required, SimDuration step = 10ms, bool start_paused = true,
            vehicle_sil::control_silkit::HubTransportOptions options = {})
    {
        SimulationControllerOptions c;
        c.registry_uri = uri;
        c.required_participants = std::move(required);
        TimeControlOptions time;
        time.step = step;
        time.start_paused = start_paused;
        c.time_control = time;
        c.shutdown_timeout = 2000ms;
        controller = std::make_unique<SimulationController>(std::move(c));
        transport = std::make_unique<HubTransport>(hub, controller->runtime(), options);
    }

    /// Waits until the agents of `names` have said that they receive commands (a moment after
    /// their hello): a write before that is refused.
    void wait_ready(const std::vector<std::string>& names)
    {
        const bool ready = eventually(
            [&] {
                std::size_t n = 0;
                for (const auto& link : transport->links())
                {
                    n += link.ready && std::find(names.begin(), names.end(), link.participant) != names.end() ? 1 : 0;
                }
                return n == names.size();
            },
            30s);
        if (!ready)
        {
            throw vehicle_sil::unit::Failure("the agents did not say that they receive commands");
        }
    }

    ~HubSide()
    {
        if (controller)
        {
            controller->stop("the test ends");
        }
        transport.reset();
        controller.reset();
    }
};

/// The target of `operation` for `peer`.
TargetResult target(const OperationResult& operation, const std::string& peer)
{
    for (const auto& t : operation.targets)
    {
        if (t.peer == peer)
        {
            return t;
        }
    }
    throw vehicle_sil::unit::Failure("the operation has no target " + peer);
}

std::string text_of(TargetStatus status)
{
    static const char* const kNames[] = {"Sent",     "Queued",    "Disconnected", "Applied", "Late",
                                         "Rejected", "Cancelled", "Invalid",      "Busy",    "Unknown"};
    return kNames[static_cast<std::size_t>(status)];
}

/// The result of operation `seq` (`what` it is, for the message), which has to settle: fails the
/// test, instead of reading an empty optional, when it did not settle within the wait.
OperationResult settled(const std::optional<OperationResult>& done, std::uint64_t seq, const std::string& what)
{
    if (!done)
    {
        throw std::runtime_error("operation " + std::to_string(seq) + " (" + what + ") did not settle within the wait");
    }
    return *done;
}

void check_status(const OperationResult& operation, const std::string& peer, TargetStatus expected)
{
    const TargetResult t = target(operation, peer);
    if (t.status != expected)
    {
        throw vehicle_sil::unit::Failure("operation " + std::to_string(operation.seq) + " for " + peer + " is " +
                                         text_of(t.status) + " (" + t.reason + "), expected " + text_of(expected));
    }
}

} // namespace

// When the gate stands still at P, the hub has every sample and result of the steps before
// P; a write made while it stands still takes effect in the next step; nothing arrives late.
TEST_CASE(values_before_a_pause_are_complete_and_a_write_while_paused_takes_effect_in_the_next_step)
{
    const InProcessRegistry registry;
    HubSide side(registry.uri, {"A", "B"});
    TestEcu a("A", registry.uri, {.step = 1ms});
    TestEcu b("B", registry.uri, {.step = 3ms});
    const std::vector<TestEcu*> ecus{&a, &b};
    start_together(*side.controller, {a.peer.get(), b.peer.get()});
    auto& controller = *side.controller;
    auto& hub = side.hub;

    const auto paused0 = controller.wait_until_paused(scaled_timeout(20s));
    CHECK(paused0.has_value());
    CHECK(*paused0 == SimTime{});
    CHECK_EQ(hub.peers().size(), std::size_t{2});
    side.wait_ready({"A", "B"});

    struct Pending
    {
        std::uint64_t untimed = 0;
        std::uint64_t timed = 0;
        SimTime paused_at{};
        std::int64_t value = 0;
    };
    std::optional<Pending> pending;
    std::vector<Pending> done;
    // Targets that are no multiples of the controller's step among them: the gate stands still
    // at its first step at or after the target.
    const SimDuration advances[] = {10ms, 20ms, 10ms, 30ms, 70ms, 10ms, 13ms, 10ms, 5ms, 40ms};
    SimTime target_time{};
    std::size_t before_p = 0;
    std::size_t at_p_arrived = 0;
    constexpr int kIterations = 150;
    for (int i = 0; i < kIterations; ++i)
    {
        target_time += advances[static_cast<std::size_t>(i) % std::size(advances)];
        controller.run_until(target_time);
        const auto paused = controller.wait_until_paused(scaled_timeout(30s));
        CHECK(paused.has_value());
        const SimTime p = *paused;
        CHECK(p >= target_time);
        CHECK(p < target_time + 10ms);
        target_time = p;

        // At once, without waiting: everything of the steps before P is in the hub.
        for (TestEcu* ecu : ecus)
        {
            const auto snapshot = hub.latest(ecu->name);
            CHECK(snapshot != nullptr);
            const SimTime first_at_or_after = first_step_at_or_after(p, ecu->options.step);
            const SimTime last_before = first_at_or_after - ecu->options.step;
            const auto steps_before = static_cast<std::uint64_t>(first_at_or_after.time_since_epoch() / ecu->options.step);
            // The step at P itself (if the ECU has one) may or may not have arrived; none after it.
            CHECK(snapshot->time >= last_before);
            CHECK(snapshot->time <= p);
            CHECK(snapshot->sequence >= steps_before);
            CHECK(snapshot->sequence <= steps_before + 1);
            // The sample is the one of that step: `steps` counts the steps, as the sequence does.
            const auto steps = value_in(hub, ecu->name, snapshot, "steps");
            CHECK(steps.has_value());
            CHECK_EQ(static_cast<std::uint64_t>(std::get<std::int64_t>(*steps)), snapshot->sequence);
            ++before_p;
            at_p_arrived += snapshot->time == p ? 1 : 0;
        }
        // And the results of the writes made at the previous pause: applied in a step before P.
        if (pending)
        {
            const auto untimed = hub.operation(pending->untimed);
            const auto timed = hub.operation(pending->timed);
            CHECK(untimed.has_value());
            CHECK(timed.has_value());
            CHECK(untimed->done());
            CHECK(timed->done());
            for (TestEcu* ecu : ecus)
            {
                check_status(*untimed, ecu->name, TargetStatus::Applied);
                check_status(*timed, ecu->name, TargetStatus::Applied);
                const SimTime next = first_step_at_or_after(pending->paused_at + SimDuration{1}, ecu->options.step);
                // With a time after the pause: the first step after the pause, exactly.
                CHECK(target(*timed, ecu->name).applied_at == next);
                CHECK(!target(*timed, ecu->name).late);
                // Without a time: the next step the ECU runs, which is the one at the pause if it
                // had not run yet, else the first after it.
                const auto applied = target(*untimed, ecu->name).applied_at;
                CHECK(applied.has_value());
                CHECK(*applied >= pending->paused_at);
                CHECK(*applied <= next);
            }
            done.push_back(*pending);
            pending.reset();
        }
        // Two writes while the simulation stands still.
        Pending now;
        now.paused_at = p;
        now.value = 100 + i;
        now.untimed = hub.write(OperationRequest{{{"A", "cmd", Value{now.value}}, {"B", "cmd", Value{now.value}}}});
        now.timed = hub.write(OperationRequest{{{"A", "timed", Value{now.value}}, {"B", "timed", Value{now.value}}},
                                               p + SimDuration{1}});
        // The agents answer while the simulation stands still.
        const auto queued = hub.wait_queued(now.timed, scaled_timeout(20s));
        CHECK(queued.has_value());
        for (TestEcu* ecu : ecus)
        {
            check_status(*queued, ecu->name, TargetStatus::Queued);
        }
        const auto accepted = hub.wait_queued(now.untimed, scaled_timeout(20s));
        CHECK(accepted.has_value());
        for (TestEcu* ecu : ecus)
        {
            const auto status = target(*accepted, ecu->name).status;
            CHECK(status == TargetStatus::Queued || status == TargetStatus::Applied);
        }
        pending = now;
    }
    CHECK_EQ(before_p, static_cast<std::size_t>(2 * kIterations));
    CHECK(at_p_arrived <= before_p); // how often the step at P had arrived already is not decided

    // While the simulation stands still at P, what the steps at P produced arrives too.
    const SimTime p = target_time;
    CHECK(eventually(
        [&] {
            for (TestEcu* ecu : ecus)
            {
                const auto snapshot = hub.latest(ecu->name);
                if (p.time_since_epoch() % ecu->options.step == SimDuration::zero() && snapshot->time != p)
                {
                    return false;
                }
            }
            return true;
        },
        20s));

    const auto stats = side.transport->stats();
    const auto links = side.transport->links();
    side.controller->stop("done");
    a.end();
    b.end();

    // The application saw each timed write in the step that applied it, and not before.
    for (const Pending& write : done)
    {
        for (TestEcu* ecu : ecus)
        {
            const SimTime applied = first_step_at_or_after(write.paused_at + SimDuration{1}, ecu->options.step);
            const auto seen = ecu->timed_at(applied);
            const auto before = ecu->timed_at(applied - ecu->options.step);
            CHECK(seen.has_value());
            CHECK(before.has_value());
            CHECK_EQ(*seen, write.value);
            CHECK(*before != write.value);
        }
    }
    CHECK_EQ(done.size(), static_cast<std::size_t>(kIterations - 1));

    // No message of a step arrived after the controller had begun a later step.
    CHECK_EQ(stats.late_messages, std::uint64_t{0});
    CHECK_EQ(stats.undecodable, std::uint64_t{0});
    CHECK_EQ(stats.unknown, std::uint64_t{0});
    CHECK_EQ(stats.hellos, std::uint64_t{2});
    CHECK(stats.messages > 2000);
    CHECK_EQ(links.size(), std::size_t{2});
    for (const auto& link : links)
    {
        CHECK(link.state == LinkState::Connected);
        CHECK(link.virtual_time);
        CHECK_EQ(link.late_messages, std::uint64_t{0});
        CHECK_EQ(link.variables, std::size_t{5}); // with ecu.connected
        CHECK(link.step == (link.participant == "A" ? SimDuration{1ms} : SimDuration{3ms}));
    }
    // The receive handlers are short: the simulation waits for them. A bound on the mean (wall
    // clock, but a thousand times what decoding a message and handing it to the hub takes; a
    // machine would have to stall for seconds in all to reach it).
    CHECK(stats.handler_calls >= stats.messages);
    CHECK(stats.handler_time / static_cast<std::int64_t>(stats.handler_calls) < 2ms);
}

// The read a Control Server makes for a snapshot: the gate's time first, then all the values in
// one look at the hub. Whatever the simulation does meanwhile (it runs, stops, goes on), the
// values are never older than the time: every step before the time is in them. And when the time
// stood still and no value is of a later step, they are the values of that moment.
TEST_CASE(the_time_and_then_all_values_are_never_older_than_the_time_while_the_simulation_runs_and_stops)
{
    const InProcessRegistry registry;
    HubSide side(registry.uri, {"A", "B"});
    TestEcu a("A", registry.uri, {.step = 1ms});
    TestEcu b("B", registry.uri, {.step = 3ms});
    start_together(*side.controller, {a.peer.get(), b.peer.get()});
    auto& controller = *side.controller;
    auto& hub = side.hub;
    CHECK(controller.wait_until_paused(scaled_timeout(20s)) == SimTime{});

    struct Look
    {
        TimeState time;
        std::vector<LatestValues> values;
    };
    const auto look = [&] {
        Look l;
        l.time = controller.time_state(); // first
        l.values = hub.latest_of({"A", "B"});
        return l;
    };
    // What is wrong with a look ("" if nothing).
    const auto wrong = [&](const Look& l) -> std::string {
        const SimDuration steps[] = {1ms, 3ms};
        for (std::size_t i = 0; i < l.values.size(); ++i)
        {
            const auto& sample = l.values[i].snapshot;
            if (l.time.now == SimTime{})
            {
                continue; // no step before 0
            }
            const SimTime last_before = first_step_at_or_after(l.time.now, steps[i]) - steps[i];
            if (!sample || sample->time < last_before)
            {
                return l.values[i].participant + " at " + std::to_string(sample ? sample->time.time_since_epoch().count() : -1)
                       + " ns is older than the last step before " + std::to_string(l.time.now.time_since_epoch().count()) + " ns";
            }
        }
        return {};
    };

    std::atomic<bool> failed{false};
    std::atomic<std::uint64_t> looks{0};
    std::atomic<std::uint64_t> moving{0};     ///< looks at a time that went on
    std::atomic<std::uint64_t> still{0};      ///< looks at a time that stood still
    std::atomic<std::uint64_t> consistent{0}; ///< of those: no value after it
    std::atomic<std::size_t> final_still{0};
    std::atomic<std::size_t> final_consistent{0};
    std::mutex failure_mutex;
    std::string failure;
    const auto record_failure = [&](std::string what) {
        {
            const std::lock_guard lock(failure_mutex);
            if (failure.empty())
            {
                failure = std::move(what);
            }
        }
        failed.store(true);
    };
    // Stopped and joined by its destructor too, so a failed CHECK below never terminates.
    std::vector<std::jthread> readers;
    readers.reserve(2);
    for (int r = 0; r < 2; ++r)
    {
        readers.emplace_back([&](const std::stop_token& stop) {
            try
            {
                for (;;)
                {
                    // Read stop before look() so that after the main thread holds the final pause
                    // and requests stop, every live reader completes one full look() while the
                    // simulation stands still before exiting.
                    const bool final_look = stop.stop_requested();
                    const Look l = look();
                    const std::string what = wrong(l);
                    if (!what.empty())
                    {
                        record_failure(what);
                        return;
                    }
                    looks.fetch_add(1);
                    moving.fetch_add(l.time.paused ? 0 : 1);
                    if (l.time.paused)
                    {
                        still.fetch_add(1);
                        const bool ok = none_after(l.values, l.time.now);
                        consistent.fetch_add(ok ? 1 : 0);
                        if (final_look)
                        {
                            final_still.fetch_add(1);
                            final_consistent.fetch_add(ok ? 1 : 0);
                        }
                    }
                    if (final_look)
                    {
                        break;
                    }
                }
            }
            catch (const std::exception& e)
            {
                record_failure(std::string("reader thread threw: ") + e.what());
            }
            catch (...)
            {
                record_failure("reader thread threw unknown exception");
            }
        });
    }

    // Mostly it runs free and is stopped (a look sees a step begin between its two reads only
    // while it runs); now and then it steps. With a look at once after each stop.
    const SimDuration advances[] = {10ms, 13ms, 40ms, 5ms, 20ms, 70ms, 10ms};
    const auto give_up = Wall::now() + scaled_timeout(120s);
    constexpr std::uint64_t kMoving = 20000;
    int rounds = 0;
    for (; (rounds < 40 || moving.load() < kMoving) && !failed.load() && Wall::now() < give_up; ++rounds)
    {
        if (rounds % 4 != 3)
        {
            controller.resume();
            std::this_thread::sleep_for(std::chrono::microseconds(1000 + 700 * (rounds % 5)));
            controller.pause();
        }
        else
        {
            controller.step(advances[static_cast<std::size_t>(rounds) % std::size(advances)]);
        }
        const auto paused = controller.wait_until_paused(scaled_timeout(30s));
        CHECK(paused.has_value());
        // Nobody lets it go on now: the look is of this moment.
        const Look l = look();
        CHECK(l.time.paused);
        CHECK(l.time.now == *paused);
        CHECK(wrong(l).empty());
        CHECK(none_after(l.values, l.time.now));
    }
    // Keep the final pause held while readers complete their final_look and join.
    for (auto& reader : readers)
    {
        reader.request_stop();
    }
    for (auto& reader : readers)
    {
        reader.join();
    }
    {
        const std::lock_guard lock(failure_mutex);
        if (!failure.empty())
        {
            throw vehicle_sil::unit::Failure(failure);
        }
    }
    CHECK(moving.load() >= kMoving);
    CHECK(looks.load() > moving.load());
    CHECK(still.load() > 0);
    CHECK(consistent.load() > 0);
    CHECK_EQ(final_still.load(), readers.size());
    CHECK_EQ(final_consistent.load(), readers.size());
    CHECK_EQ(side.transport->stats().late_messages, std::uint64_t{0});
}

// A parameter written in the window before the start is what the application sees in its
// step at 0, whatever the order in which the ECUs and the controller come up.
TEST_CASE(a_write_in_the_start_window_is_seen_in_the_first_step_in_every_start_order)
{
    std::mt19937 rng(20261112);
    const auto jitter = [&rng] { std::this_thread::sleep_for(std::chrono::microseconds(rng() % 15000)); };
    constexpr int kRounds = 4;
    for (int round = 0; round < kRounds; ++round)
    {
        for (int order = 0; order < 5; ++order)
        {
            const InProcessRegistry registry;
            const std::int64_t base = 1000 + round * 100 + order * 10;
            std::unique_ptr<HubSide> side;
            std::unique_ptr<TestEcu> ecus[2];
            std::vector<std::thread> starters;
            std::thread controller_thread;
            std::string start_error;
            HelloReport hellos;
            std::optional<OperationResult> queued;
            std::uint64_t seq = 0;

            const auto make_hub = [&] {
                side = std::make_unique<HubSide>(registry.uri, std::vector<std::string>{"A", "B"});
                side->controller->set_start_window([&, s = side.get()](const StartWindow& window) {
                    hellos = s->transport->wait_for_hellos({"A", "B"}, std::min(window.deadline(), Wall::now() + 20s),
                                                           [&window] { return window.cancelled(); });
                    seq = s->hub.write(OperationRequest{{{"A", "gain", Value{base}}, {"B", "gain", Value{base + 1}}}});
                    queued = s->hub.wait_queued(seq, scaled_timeout(20s));
                });
            };
            const auto make_ecu = [&](int i) {
                ecus[i] = std::make_unique<TestEcu>(i == 0 ? "A" : "B", registry.uri, EcuOptions{.step = i == 0 ? 1ms : 3ms});
            };
            const auto start_ecu = [&](int i) {
                starters.emplace_back([&, i] {
                    try
                    {
                        ecus[i]->peer->start(60s);
                    }
                    catch (const std::exception&)
                    {
                        // Seen below: the controller's start fails too.
                    }
                });
            };
            const auto start_controller = [&] {
                controller_thread = std::thread([&] {
                    try
                    {
                        side->controller->start(60s);
                    }
                    catch (const std::exception& e)
                    {
                        start_error = e.what();
                    }
                });
            };
            switch (order)
            {
            case 0: // the hub's side first
                make_hub();
                jitter();
                make_ecu(0);
                make_ecu(1);
                start_ecu(0);
                start_ecu(1);
                jitter();
                start_controller();
                break;
            case 1: // the ECUs exist (their hello is published) before the controller's participant does
                make_ecu(0);
                make_ecu(1);
                jitter();
                make_hub();
                start_ecu(0);
                start_ecu(1);
                jitter();
                start_controller();
                break;
            case 2: // the ECUs wait in start() when the controller appears
                make_ecu(0);
                make_ecu(1);
                start_ecu(0);
                start_ecu(1);
                std::this_thread::sleep_for(30ms);
                jitter();
                make_hub();
                jitter();
                start_controller();
                break;
            case 3: // the controller waits in start() when the ECUs appear
                make_hub();
                start_controller();
                std::this_thread::sleep_for(30ms);
                jitter();
                make_ecu(0);
                start_ecu(0);
                jitter();
                make_ecu(1);
                start_ecu(1);
                break;
            default: // one ECU before the controller, one after
                make_ecu(0);
                start_ecu(0);
                jitter();
                make_hub();
                start_controller();
                std::this_thread::sleep_for(30ms);
                jitter();
                make_ecu(1);
                start_ecu(1);
                break;
            }
            controller_thread.join();
            for (auto& t : starters)
            {
                t.join();
            }
            CHECK(start_error.empty());
            CHECK_EQ(hellos.connected.size(), std::size_t{2});
            CHECK(hellos.missing.empty());
            // Both agents accepted the parameter before the start.
            CHECK(queued.has_value());
            check_status(*queued, "A", TargetStatus::Queued);
            check_status(*queued, "B", TargetStatus::Queued);

            auto& controller = *side->controller;
            const auto paused = controller.wait_until_paused(scaled_timeout(20s));
            CHECK(paused.has_value());
            CHECK(*paused == SimTime{});
            controller.run_until(at(30ms));
            CHECK(controller.wait_until_paused(scaled_timeout(20s)).has_value());
            // Applied in the step at 0, and reported by the time the gate stands at 30 ms.
            const auto result = side->hub.operation(seq);
            CHECK(result.has_value());
            for (const char* name : {"A", "B"})
            {
                check_status(*result, name, TargetStatus::Applied);
                CHECK(target(*result, name).applied_at == SimTime{});
            }
            CHECK(hub_value(side->hub, "A", "gain") == Value{base});
            CHECK(hub_value(side->hub, "B", "gain") == Value{base + 1});
            // A parameter is refused once the simulation has run.
            const std::uint64_t later = side->hub.write(OperationRequest{{{"A", "gain", Value{std::int64_t{5}}}}});
            const auto refused = side->hub.wait_done(later, scaled_timeout(20s));
            CHECK(refused.has_value());
            check_status(*refused, "A", TargetStatus::Invalid);
            CHECK_EQ(side->transport->stats().late_messages, std::uint64_t{0});

            controller.stop("done");
            ecus[0]->end();
            ecus[1]->end();
            // What the application saw in its step at 0.
            CHECK_EQ(ecus[0]->gain_at_step0.load(), base);
            CHECK_EQ(ecus[1]->gain_at_step0.load(), base + 1);
            side.reset();
        }
    }
}

TEST_CASE(a_missing_hello_ends_the_wait_at_its_deadline_and_a_stop_request_ends_it_at_once)
{
    {
        // An ECU with variables and no transport: the wait ends at its deadline, and the
        // simulation starts without it being a peer.
        const InProcessRegistry registry;
        HubSide side(registry.uri, {"A", "Silent"});
        TestEcu a("A", registry.uri);
        TestEcu silent("Silent", registry.uri, {.transport = false});
        HelloReport first;
        HelloReport hellos;
        Wall::duration waited{};
        side.controller->set_start_window([&](const StartWindow& window) {
            // A's hello comes (how soon depends on the machine): first that, within the window,
            // then the wait that only its deadline ends.
            first = side.transport->wait_for_hellos({"A"}, std::min(window.deadline(), Wall::now() + scaled_timeout(30s)),
                                                    [&window] { return window.cancelled(); });
            const auto begin = Wall::now();
            hellos = side.transport->wait_for_hellos({"A", "Silent"}, begin + 300ms, [&window] { return window.cancelled(); });
            waited = Wall::now() - begin;
        });
        start_together(*side.controller, {a.peer.get(), silent.peer.get()});
        CHECK(first.connected == std::vector<std::string>{"A"});
        CHECK(hellos.connected == std::vector<std::string>{"A"});
        CHECK(hellos.missing == std::vector<std::string>{"Silent"});
        CHECK(hellos.mismatched.empty());
        CHECK(hellos.ended.empty());
        CHECK(!hellos.cancelled);
        CHECK(waited >= 300ms);
        CHECK_EQ(side.hub.peers().size(), std::size_t{1});
        CHECK(side.controller->wait_until_paused(scaled_timeout(20s)).has_value());
    }
    {
        // A stop requested while the window waits: the wait ends, the start goes on (and the
        // stop is then carried out) instead of waiting for the deadline.
        const InProcessRegistry registry;
        HubSide side(registry.uri, {"Silent"});
        TestEcu silent("Silent", registry.uri, {.transport = false});
        HelloReport hellos;
        std::atomic<bool> waiting{false};
        side.controller->set_start_window([&](const StartWindow& window) {
            waiting.store(true);
            hellos = side.transport->wait_for_hellos({"Silent"}, Wall::now() + 120s, [&window] { return window.cancelled(); });
        });
        std::thread stopper([&] {
            if (eventually([&] { return waiting.load(); }, 60s))
            {
                std::this_thread::sleep_for(50ms);
                side.controller->runtime().request_stop("the test stops it in the window");
            }
        });
        const auto begin = Wall::now();
        start_together(*side.controller, {silent.peer.get()}, 60s);
        stopper.join();
        CHECK(Wall::now() - begin < 30s);
        CHECK(hellos.cancelled);
        CHECK(hellos.missing == std::vector<std::string>{"Silent"});
        // The stop that was requested in the window ends the simulation in order.
        const auto state = side.controller->wait_until_finished(scaled_timeout(20s));
        CHECK(state == orch::ParticipantState::Shutdown);
    }
}

TEST_CASE(a_hello_of_another_version_is_reported_and_makes_no_peer)
{
    const InProcessRegistry registry;
    HubSide side(registry.uri, {"A"});
    TestEcu a("A", registry.uri);
    // Participants outside the simulation's lifecycle that say hello in a later version and in an
    // earlier one (an ECU built with an older vehicle-sil).
    namespace detail = vehicle_sil::control_silkit::detail;
    const auto say_hello = [&registry](const std::string& name, std::uint16_t version, std::uint64_t session) {
        auto participant = SilKit::CreateParticipant(
            SilKit::Config::ParticipantConfigurationFromString(vehicle_sil::default_participant_configuration(registry.uri)), name,
            registry.uri);
        auto* publisher = participant->CreateDataPublisher(detail::kHelloTopic, detail::spec(detail::kHelloTopic), 1);
        wire::Hello hello;
        hello.participant = name;
        hello.session = session;
        wire::Bytes bytes;
        std::string why;
        CHECK(wire::encode_hello(hello, bytes, why));
        bytes[4] = static_cast<std::uint8_t>(version);
        bytes.push_back(0x55); // whatever that version has there
        publisher->Publish(detail::span_of(bytes));
        return participant;
    };
    auto newer = say_hello("Newer", wire::kVersion + 1, 5);
    auto older = say_hello("Older", wire::kVersion - 1, 6);
    // And something that is no message at all.
    auto* noise = newer->CreateDataPublisher("noise", detail::spec(detail::kStepTopic), 0);

    HelloReport hellos;
    side.controller->set_start_window([&](const StartWindow& window) {
        // Returns as soon as each has answered one way or the other, long before the deadline.
        hellos = side.transport->wait_for_hellos({"Newer", "Older", "A"}, Wall::now() + 60s, [&window] { return window.cancelled(); });
    });
    const auto begin = Wall::now();
    start_together(*side.controller, {a.peer.get()}, 60s);
    CHECK(Wall::now() - begin < 30s);
    CHECK((hellos.mismatched == std::vector<std::string>{"Newer", "Older"}));
    CHECK(hellos.connected == std::vector<std::string>{"A"});
    CHECK(hellos.missing.empty());
    std::size_t found = 0;
    for (const auto& link : side.transport->links())
    {
        if (link.participant == "Newer" || link.participant == "Older")
        {
            ++found;
            CHECK(link.state == LinkState::VersionMismatch);
            CHECK_EQ(link.version, static_cast<std::uint16_t>(link.participant == "Newer" ? wire::kVersion + 1 : wire::kVersion - 1));
        }
    }
    CHECK_EQ(found, std::size_t{2});
    CHECK_EQ(side.hub.peers().size(), std::size_t{1});

    const wire::Bytes junk{'n', 'o', 't', ' ', 'a', ' ', 'm', 'e', 's', 's', 'a', 'g', 'e'};
    noise->Publish(detail::span_of(junk));
    CHECK(eventually([&] { return side.transport->stats().undecodable >= 3; }, 20s));
    // The simulation is not disturbed.
    side.controller->run_until(at(20ms));
    CHECK(side.controller->wait_until_paused(scaled_timeout(20s)).has_value());
    CHECK(side.hub.latest("A") != nullptr);
    side.controller->stop("done");
    a.end();
}

TEST_CASE(a_participant_that_leaves_in_the_start_window_ends_the_wait)
{
    const InProcessRegistry registry;
    HubSide side(registry.uri, {"Gone"});
    // A coordinated participant that gets as far as the window and then disappears without a word.
    auto gone = SilKit::CreateParticipant(
        SilKit::Config::ParticipantConfigurationFromString(vehicle_sil::default_participant_configuration(registry.uri)), "Gone",
        registry.uri);
    auto* lifecycle = gone->CreateLifecycleService({orch::OperationMode::Coordinated});
    auto done = lifecycle->StartLifecycle();

    HelloReport hellos;
    std::atomic<bool> waiting{false};
    side.controller->set_start_window([&](const StartWindow& window) {
        waiting.store(true);
        hellos = side.transport->wait_for_hellos({"Gone"}, window.deadline(), [&window] { return window.cancelled(); });
    });
    std::thread leaver([&] {
        if (eventually([&] { return waiting.load(); }, 60s))
        {
            std::this_thread::sleep_for(50ms);
            gone.reset(); // the connection is lost
        }
    });
    const auto begin = Wall::now();
    // The start cannot succeed any more (a required participant is gone); it fails at its
    // timeout, and neither it nor the window hangs.
    CHECK(throws<std::runtime_error>([&] { side.controller->start(1500ms); }));
    leaver.join();
    CHECK(Wall::now() - begin < 30s);
    CHECK(hellos.ended == std::vector<std::string>{"Gone"});
    CHECK(hellos.missing.empty());
}

TEST_CASE(start_window_of_the_controller_is_checked_and_its_failure_fails_the_start)
{
    const InProcessRegistry registry;
    {
        HubSide side(registry.uri, {"A"});
        CHECK(throws<std::invalid_argument>([&] { side.controller->set_start_window({}); }));
        side.controller->set_start_window([](const StartWindow&) {});
        CHECK(throws<std::logic_error>([&] { side.controller->set_start_window([](const StartWindow&) {}); }));
    }
    {
        // The function throws: the simulation starts all the same (nobody is left waiting), and
        // start() says what happened.
        HubSide side(registry.uri, {"A"});
        TestEcu a("A", registry.uri);
        std::atomic<bool> cancelled_in_window{true};
        side.controller->set_start_window([&](const StartWindow& window) {
            cancelled_in_window.store(window.cancelled());
            throw std::runtime_error("the window's work failed");
        });
        std::string error;
        std::thread ecu([&] { a.peer->start(60s); });
        try
        {
            side.controller->start(60s);
        }
        catch (const std::runtime_error& e)
        {
            error = e.what();
        }
        ecu.join();
        CHECK(error.find("the start window failed: the window's work failed") != std::string::npos);
        CHECK(!cancelled_in_window.load());
        CHECK(side.controller->wait_until_paused(scaled_timeout(20s)).has_value());
    }
    {
        // The function does not return before start()'s timeout: start() throws at its timeout,
        // the function is told, and the destructor waits for it.
        HubSide side(registry.uri, {"A"});
        TestEcu a("A", registry.uri);
        std::atomic<bool> told{false};
        side.controller->set_start_window([&](const StartWindow& window) {
            while (!window.cancelled())
            {
                std::this_thread::sleep_for(5ms);
            }
            told.store(true);
        });
        std::thread ecu([&] {
            try
            {
                a.peer->start(60s);
            }
            catch (const std::exception&)
            {
            }
        });
        const auto begin = Wall::now();
        CHECK(throws<StartTimeoutError>([&] { side.controller->start(700ms); }));
        CHECK(Wall::now() - begin < 20s);
        CHECK(eventually([&] { return told.load(); }, 20s));
        ecu.join(); // the window was completed after all, so the ECU started
    }
}

TEST_CASE(the_end_of_an_agent_settles_the_operations_that_wait_for_it)
{
    const InProcessRegistry registry;
    HubSide side(registry.uri, {"A", "B", "Failing"});
    // The hub answers every last word here, so no ECU waits long: with plenty of time for the
    // answer, what the hub has when end() has returned does not depend on how busy the machine is.
    TestEcu a("A", registry.uri, {.last_word_wait = 60s});
    TestEcu b("B", registry.uri, {.last_word_wait = 60s});
    TestEcu failing("Failing", registry.uri, {.fail_at = at(15ms), .last_word_wait = 60s});
    start_together(*side.controller, {a.peer.get(), b.peer.get(), failing.peer.get()});
    auto& hub = side.hub;
    CHECK(side.controller->wait_until_paused(scaled_timeout(20s)).has_value());
    side.wait_ready({"A", "B", "Failing"});

    // Writes far in the future: queued on each agent.
    const SimTime far = at(std::chrono::hours(1));
    const std::uint64_t seq = hub.write(
        OperationRequest{{{"A", "cmd", Value{std::int64_t{1}}}, {"B", "cmd", Value{std::int64_t{1}}}, {"Failing", "cmd", Value{std::int64_t{1}}}},
                         far});
    const auto queued = hub.wait_queued(seq, scaled_timeout(20s));
    CHECK(queued.has_value());
    for (const char* name : {"A", "B", "Failing"})
    {
        check_status(*queued, name, TargetStatus::Queued);
    }

    // One ECU fails in a step: its lifecycle goes to Error, and what waits for it is settled
    // (nobody can say whether a later result would have come).
    side.controller->resume();
    CHECK(eventually(
        [&] {
            const auto op = hub.operation(seq);
            return op && target(*op, "Failing").status == TargetStatus::Unknown;
        },
        20s));
    const auto after_failure = hub.operation(seq);
    CHECK(target(*after_failure, "Failing").reason.find("lifecycle state Error") != std::string::npos);
    check_status(*after_failure, "A", TargetStatus::Queued);
    for (const auto& peer : hub.peers())
    {
        CHECK_EQ(peer.connected, peer.participant != "Failing");
    }
    // A write to the agent that has ended is refused at once.
    const std::uint64_t refused = hub.write(OperationRequest{{{"Failing", "cmd", Value{std::int64_t{2}}}}});
    const auto refused_result = hub.wait_done(refused, scaled_timeout(20s));
    CHECK(refused_result.has_value());
    check_status(*refused_result, "Failing", TargetStatus::Invalid);

    // The others end in order: their last word carries the cancelled writes. From the moment
    // their lifecycle stops, a write is refused at once (were their last word not to arrive,
    // nothing else would settle it).
    side.controller->abort();
    CHECK(eventually([&] { return has_finished(side.controller->runtime().peer_status("A")); }, 20s));
    const std::uint64_t too_late = hub.write(OperationRequest{{{"A", "cmd", Value{std::int64_t{3}}}}});
    const auto too_late_result = hub.wait_done(too_late, scaled_timeout(20s));
    CHECK(too_late_result.has_value());
    check_status(*too_late_result, "A", TargetStatus::Invalid);
    // The ECU ends as its process would: the transport, and right after it the participant. The
    // transport has waited for the hub's answer to its last word, and the hub answers after it
    // has ended the connection: nothing is left to wait for here.
    a.end();
    check_status(*hub.operation(seq), "A", TargetStatus::Cancelled);
    CHECK(!hub.wait_done(seq, 100ms).has_value()); // B is still open
    b.end();
    const auto all = hub.wait_done(seq, 0ms);
    CHECK(all.has_value());
    check_status(*all, "A", TargetStatus::Cancelled);
    check_status(*all, "B", TargetStatus::Cancelled);
    check_status(*all, "Failing", TargetStatus::Unknown);
    for (const auto& link : side.transport->links())
    {
        CHECK(link.state == LinkState::Ended);
    }
    for (const auto& peer : hub.peers())
    {
        CHECK(!peer.connected);
    }
    // The failed ECU's process ends too and its agent says its last word, for a connection that
    // has ended already: answered all the same (the ECU does not wait for nothing), and not
    // counted as a message nobody knows.
    const auto before = side.transport->stats();
    CHECK_EQ(before.last_words, std::uint64_t{2});
    const auto began = Wall::now();
    failing.end();
    CHECK(Wall::now() - began < 50s);
    CHECK_EQ(side.transport->stats().last_words, std::uint64_t{3});
    CHECK_EQ(side.transport->stats().unknown, std::uint64_t{0});
}

// An ECU's process destroys its participant right after the transport. SIL Kit drops what the
// participant has not written to the socket by then, and the last word waits behind every earlier
// send to the hub's participant: here behind megabytes of another topic. The transport therefore
// waits for the hub's answer before it lets the participant go.
TEST_CASE(the_last_word_arrives_though_the_participant_goes_right_after_it_with_a_large_send_under_way)
{
    const InProcessRegistry registry;
    HubSide side(registry.uri, {"A"});
    const char* const kNoise = "vehicle_sil.test.noise";
    std::atomic<std::uint64_t> noise_received{0};
    side.controller->runtime().participant().CreateDataSubscriber(
        kNoise, topics::spec(kNoise),
        [&noise_received](pubsub::IDataSubscriber*, const pubsub::DataMessageEvent& event) { noise_received += event.data.size(); });
    TestEcu a("A", registry.uri, {.last_word_wait = 60s});
    auto* const noise = a.peer->runtime().participant().CreateDataPublisher(kNoise, topics::spec(kNoise), 0);
    start_together(*side.controller, {a.peer.get()});
    CHECK(side.controller->wait_until_paused(scaled_timeout(20s)).has_value());
    side.wait_ready({"A"});
    const std::uint64_t seq = side.hub.write(OperationRequest{{{"A", "cmd", Value{std::int64_t{1}}}}, at(std::chrono::hours(1))});
    CHECK(side.hub.wait_queued(seq, scaled_timeout(20s)).has_value());
    side.controller->abort();
    CHECK(eventually([&] { return has_finished(side.controller->runtime().peer_status("A")); }, 20s));

    a.peer->stop("the test ECU ends");
    const std::vector<std::uint8_t> big(4 * 1024 * 1024, 0x5A);
    for (int i = 0; i < 4; ++i)
    {
        noise->Publish(topics::span_of(big));
    }
    a.transport.reset();
    a.peer.reset();
    const auto done = side.hub.wait_done(seq, 0ms);
    CHECK(done.has_value());
    check_status(*done, "A", TargetStatus::Cancelled);
    CHECK(side.transport->links().at(0).state == LinkState::Ended);
    CHECK(!side.hub.peers().at(0).connected);
}

TEST_CASE(closing_the_hub_transport_settles_what_is_open)
{
    const InProcessRegistry registry;
    HubSide side(registry.uri, {"A"});
    TestEcu a("A", registry.uri);
    start_together(*side.controller, {a.peer.get()});
    CHECK(side.controller->wait_until_paused(scaled_timeout(20s)).has_value());
    side.wait_ready({"A"});
    const std::uint64_t seq = side.hub.write(OperationRequest{{{"A", "cmd", Value{std::int64_t{1}}}}, at(std::chrono::hours(1))});
    CHECK(side.hub.wait_queued(seq, scaled_timeout(20s)).has_value());
    side.transport.reset();
    const auto closed = side.hub.wait_done(seq, scaled_timeout(20s));
    CHECK(closed.has_value());
    check_status(*closed, "A", TargetStatus::Unknown);
    CHECK(!side.hub.peers().at(0).connected);
    // A write now is not sent.
    const std::uint64_t later = side.hub.write(OperationRequest{{{"A", "cmd", Value{std::int64_t{2}}}}});
    check_status(settled(side.hub.wait_done(later, scaled_timeout(20s)), later, "a write after the hub transport was closed"), "A", TargetStatus::Invalid);
    side.controller->stop("done");
    a.end();
}

TEST_CASE(a_sample_larger_than_a_message_arrives_whole)
{
    const InProcessRegistry registry;
    HubSide side(registry.uri, {"Big"});
    TestEcu big("Big", registry.uri, {.extra_outputs = 700, .max_message_bytes = wire::kMinMessageBytes});
    start_together(*side.controller, {big.peer.get()});
    CHECK(side.controller->wait_until_paused(scaled_timeout(20s)).has_value());
    side.controller->run_until(at(50ms));
    const auto paused = side.controller->wait_until_paused(scaled_timeout(20s));
    CHECK(paused.has_value());
    const auto snapshot = side.hub.latest("Big");
    CHECK(snapshot != nullptr);
    CHECK_EQ(snapshot->values.size(), std::size_t{705}); // ecu.connected first
    CHECK(snapshot->time >= *paused - 1ms);
    for (std::size_t i = 0; i < 700; ++i)
    {
        CHECK(snapshot->values[5 + i] == Value{static_cast<std::int64_t>(i) * 3});
    }
    const auto agent_stats = big.transport->stats();
    const auto steps = static_cast<std::uint64_t>(std::get<std::int64_t>(*value_in(side.hub, "Big", snapshot, "steps")));
    // 700 integers of 9 bytes in messages of at most 2048 bytes: at least 4 messages a step.
    CHECK(agent_stats.step_messages >= 4 * steps);
    CHECK(agent_stats.step_bytes / agent_stats.step_messages <= wire::kMinMessageBytes);
    const auto stats = side.transport->stats();
    CHECK_EQ(stats.late_messages, std::uint64_t{0});
    CHECK_EQ(stats.unknown, std::uint64_t{0});
    side.controller->stop("done");
    big.end();
}

TEST_CASE(a_real_time_peer_is_a_peer_too_and_a_restarted_one_replaces_the_old)
{
    const InProcessRegistry registry;
    HubSide side(registry.uri, {"A"}, 10ms, false);
    TestEcu a("A", registry.uri);
    auto real = std::make_unique<TestEcu>("Real", registry.uri, EcuOptions{.virtual_time = false});
    real->peer->start(30s);
    start_together(*side.controller, {a.peer.get()});
    auto& hub = side.hub;

    // Its values arrive (without any promise about when), and a write takes effect.
    CHECK(eventually([&] { return hub.latest("Real") != nullptr && hub.latest("Real")->sequence >= 3; }, 30s));
    // It joined on its own: a write goes out once it has said that it receives commands.
    side.wait_ready({"Real"});
    const std::uint64_t seq = hub.write(OperationRequest{{{"Real", "cmd", Value{std::int64_t{9}}}}});
    const auto result = hub.wait_done(seq, scaled_timeout(30s));
    CHECK(result.has_value());
    check_status(*result, "Real", TargetStatus::Applied);
    CHECK(eventually([&] { return hub_value(hub, "Real", "cmd") == Value{std::int64_t{9}}; }, 30s));
    std::string first_incarnation;
    for (const auto& link : side.transport->links())
    {
        if (link.participant == "Real")
        {
            CHECK(!link.virtual_time);
            CHECK(link.state == LinkState::Connected);
        }
    }
    for (const auto& peer : hub.peers())
    {
        if (peer.participant == "Real")
        {
            first_incarnation = peer.incarnation;
            CHECK(!peer.virtual_time); // as its hello said
        }
        else
        {
            CHECK(peer.virtual_time);
        }
    }
    CHECK_EQ(first_incarnation.size(), std::size_t{16});

    // It ends, and is started anew under the same name: a new incarnation of the same peer.
    real->end();
    CHECK(eventually(
        [&] {
            for (const auto& peer : hub.peers())
            {
                if (peer.participant == "Real")
                {
                    return !peer.connected;
                }
            }
            return false;
        },
        30s));
    // The registry may still hold the name of the process that has just gone: the peer waits for it
    // (PeerOptions::name_in_use_wait).
    real = std::make_unique<TestEcu>("Real", registry.uri, EcuOptions{.virtual_time = false});
    real->peer->start(30s);
    CHECK(eventually(
        [&] {
            for (const auto& peer : hub.peers())
            {
                if (peer.participant == "Real")
                {
                    return peer.connected && peer.incarnation != first_incarnation;
                }
            }
            return false;
        },
        30s));
    CHECK(eventually(
        [&] {
            for (const auto& link : side.transport->links())
            {
                if (link.participant == "Real")
                {
                    return link.ready;
                }
            }
            return false;
        },
        30s));
    const std::uint64_t again = hub.write(OperationRequest{{{"Real", "cmd", Value{std::int64_t{11}}}}});
    check_status(settled(hub.wait_done(again, scaled_timeout(30s)), again, "a write to the restarted Real"), "Real", TargetStatus::Applied);
    // Real-time messages are not measured against the virtual time.
    CHECK_EQ(side.transport->stats().late_messages, std::uint64_t{0});

    side.controller->stop("done");
    real->end();
    a.end();
}

TEST_CASE(transports_are_made_before_the_start_and_one_per_agent)
{
    const InProcessRegistry registry;
    {
        TestEcu a("A", registry.uri, {.transport = false});
        AgentTransportOptions bad;
        bad.max_message_bytes = wire::kMinMessageBytes - 1;
        CHECK(throws<std::invalid_argument>([&] { AgentTransport t(a.peer->agent(), a.peer->runtime(), bad); }));
        AgentTransport first(a.peer->agent(), a.peer->runtime());
        CHECK(first.session() != 0);
        CHECK_EQ(a.peer->agent().transports(), std::size_t{1});
        // The agent has one step sink.
        CHECK(throws_with<std::logic_error>([&] { AgentTransport second(a.peer->agent(), a.peer->runtime()); }, "step sink"));
        CHECK_EQ(a.peer->agent().transports(), std::size_t{1});
    }
    {
        HubSide side(registry.uri, {"A"});
        TestEcu a("A", registry.uri, {.transport = false});
        start_together(*side.controller, {a.peer.get()});
        CHECK(throws_with<std::logic_error>([&] { AgentTransport t(a.peer->agent(), a.peer->runtime()); }, "before the ECU starts"));
        Hub other;
        CHECK(throws_with<std::logic_error>([&] { HubTransport t(other, side.controller->runtime()); }, "before it starts"));
        CHECK_EQ(a.peer->agent().transports(), std::size_t{0});
        side.controller->stop("done");
    }
}

namespace {

/// A participant that speaks the agent's side by hand: whatever bytes the test gives it. It
/// answers the hub's probes only if told to.
/// The first of `prefix`0, `prefix`1, ... whose group of commands is `group` (`same`), or is not.
std::string name_in_group(const std::string& prefix, std::size_t group, bool same)
{
    for (int i = 0;; ++i)
    {
        std::string name = prefix + std::to_string(i);
        if ((topics::command_group(name) == group) == same)
        {
            return name;
        }
    }
}

struct RawAgent
{
    std::string name;
    std::uint64_t session;
    std::mutex mutex;
    std::vector<wire::Bytes> commands; ///< guarded by mutex: the commands for its session, as they arrived
    std::atomic<bool> answers{false};
    std::atomic<int> probes{0};
    std::atomic<int> last_word_answers{0}; ///< received for its session; it takes no other notice of them
    std::atomic<int> others{0};            ///< probes and commands for another session that reached it
    /// Called for each of them before it is counted, on the participant's SIL Kit thread (set
    /// before the first can come): what a test wants to see at the moment the answer arrives.
    std::function<void()> on_last_word_answer;
    std::unique_ptr<SilKit::IParticipant> participant;
    pubsub::IDataPublisher* hello_out = nullptr;
    pubsub::IDataPublisher* step_out = nullptr;
    pubsub::IDataPublisher* submitted_out = nullptr;

    /// `grouped`: it subscribes to the commands of its name's group, as an AgentTransport does
    /// (else to the commands of every group).
    RawAgent(std::string agent_name, const std::string& uri, std::uint64_t agent_session, bool grouped = false) :
      name(std::move(agent_name)), session(agent_session)
    {
        // A process started anew under the name of one that has just gone: the registry may refuse
        // the name until it has seen the end of the old connection (on a slow machine that takes a
        // while); create_participant() tries again until then.
        participant = vehicle_sil::create_participant(
            SilKit::Config::ParticipantConfigurationFromString(vehicle_sil::default_participant_configuration(uri)), name, uri,
            30s);
        hello_out = participant->CreateDataPublisher(topics::kHelloTopic, topics::spec(topics::kHelloTopic), 1);
        step_out = participant->CreateDataPublisher(topics::kStepTopic, topics::spec(topics::kStepTopic), 0);
        submitted_out = participant->CreateDataPublisher(topics::kSubmittedTopic, topics::spec(topics::kSubmittedTopic), 0);
        participant->CreateDataSubscriber(topics::kCommandTopic,
                                          grouped ? topics::command_spec(topics::command_group(name))
                                                  : topics::spec(topics::kCommandTopic),
                                          [this](pubsub::IDataSubscriber*, const pubsub::DataMessageEvent& event) {
                                              const auto to = wire::addressed({event.data.data(), event.data.size()});
                                              if (to && to->session != session &&
                                                  (to->kind == wire::Kind::Probe || to->kind == wire::Kind::Command))
                                              {
                                                  ++others;
                                              }
                                              if (to && to->kind == wire::Kind::Probe && to->session == session)
                                              {
                                                  ++probes;
                                                  if (answers.load())
                                                  {
                                                      ready();
                                                  }
                                              }
                                              if (to && to->kind == wire::Kind::Command && to->session == session)
                                              {
                                                  const std::lock_guard lock(mutex);
                                                  commands.emplace_back(event.data.begin(), event.data.end());
                                              }
                                              if (to && to->kind == wire::Kind::LastWordReceived && to->session == session)
                                              {
                                                  if (on_last_word_answer)
                                                  {
                                                      on_last_word_answer();
                                                  }
                                                  ++last_word_answers;
                                              }
                                          });
    }
    ~RawAgent() { participant.reset(); } // first: its handler uses the members

    /// A hello with `variables` variables of the types Bool, Integer, Real, Bool, ... in turn.
    void hello(std::size_t variables, const std::string& as = {}, std::uint64_t with_session = 0, bool reporting = false)
    {
        wire::Hello h;
        h.participant = as.empty() ? name : as;
        h.session = with_session != 0 ? with_session : session;
        for (std::size_t i = 0; i < variables; ++i)
        {
            VariableInfo v;
            v.name = "v" + std::to_string(i);
            v.type = i % 3 == 0 ? ValueType::Bool : i % 3 == 1 ? ValueType::Integer : ValueType::Real;
            v.causality = Causality::Input;
            if (reporting)
            {
                v.availability = Availability::Unknown;
            }
            h.schema.push_back(std::move(v));
        }
        wire::Bytes bytes;
        std::string why;
        if (!wire::encode_hello(h, bytes, why))
        {
            throw vehicle_sil::unit::Failure(why);
        }
        hello_out->Publish(topics::span_of(bytes));
    }

    /// A virtual-time reporting hello with `variables` Real outputs (`step` = `sample_period` = 10 ms).
    void hello_reals(std::size_t variables, std::uint64_t with_session)
    {
        wire::Hello h;
        h.participant = name;
        h.session = with_session;
        h.virtual_time = true;
        h.step = 10ms;
        h.sample_period = 10ms;
        h.schema.reserve(variables);
        for (std::size_t i = 0; i < variables; ++i)
        {
            VariableInfo v;
            v.name = "v" + std::to_string(i);
            v.type = ValueType::Real;
            v.causality = Causality::Output;
            v.availability = Availability::Unknown;
            h.schema.push_back(std::move(v));
        }
        wire::Bytes bytes;
        std::string why;
        if (!wire::encode_hello(h, bytes, why))
        {
            throw vehicle_sil::unit::Failure(why);
        }
        hello_out->Publish(topics::span_of(bytes));
    }
    void ready()
    {
        wire::Bytes bytes;
        wire::encode_session(wire::Kind::Ready, session, bytes);
        submitted_out->Publish(topics::span_of(bytes));
    }
    void step(const wire::Bytes& bytes) { step_out->Publish(topics::span_of(bytes)); }
    /// Waits until the hub's subscriber on `kStepTopic` has discovered this agent's `step_out`
    /// publisher (`history = 0`). Requires that `hello()` has already been accepted by the hub so
    /// that an empty step message is counted as a known message rather than `unknown`.
    [[nodiscard]] bool wait_step_connected(const HubTransport& hub_transport)
    {
        const std::vector<CommandResult> ping_result{CommandResult{}};
        wire::Bytes ping;
        wire::Bytes scratch;
        wire::encode_step(session, at(0ms), false, ping_result, {}, nullptr, nullptr, wire::kMaxMessageBytes, scratch,
                          [&](const wire::Bytes& m) { ping = m; });
        const std::uint64_t before = hub_transport.stats().messages;
        return eventually(
            [&] {
                step(ping);
                return hub_transport.stats().messages > before;
            },
            30s);
    }
    void submitted(const wire::SubmittedMessage& message)
    {
        wire::Bytes bytes;
        wire::encode_submitted(message, bytes);
        submitted_out->Publish(topics::span_of(bytes));
    }
    [[nodiscard]] std::vector<wire::Bytes> commands_so_far()
    {
        const std::lock_guard lock(mutex);
        return commands;
    }
};

/// A participant that speaks the hub's side by hand, as a hub from before the answer to the last
/// word existed: it asks the agents that said hello whether they receive commands, notes their
/// last words, and answers none.
struct RawHub
{
    std::mutex mutex;
    std::map<std::string, std::uint64_t> sessions; ///< guarded by mutex: by participant, from its hello
    std::set<std::uint64_t> ready;                 ///< guarded by mutex
    std::set<std::uint64_t> last_words;            ///< guarded by mutex: the sessions that said theirs
    std::unique_ptr<SilKit::IParticipant> participant;
    pubsub::IDataPublisher* command_out = nullptr;

    explicit RawHub(const std::string& uri)
    {
        participant = vehicle_sil::create_participant(
            SilKit::Config::ParticipantConfigurationFromString(vehicle_sil::default_participant_configuration(uri)), "OldHub",
            uri, 30s);
        command_out = participant->CreateDataPublisher(topics::kCommandTopic, topics::spec(topics::kCommandTopic), 0);
        participant->CreateDataSubscriber(topics::kHelloTopic, topics::spec(topics::kHelloTopic),
                                          [this](pubsub::IDataSubscriber*, const pubsub::DataMessageEvent& event) {
                                              wire::Hello hello;
                                              if (!wire::decode_hello({event.data.data(), event.data.size()}, hello))
                                              {
                                                  const std::lock_guard lock(mutex);
                                                  sessions[hello.participant] = hello.session;
                                              }
                                          });
        participant->CreateDataSubscriber(topics::kSubmittedTopic, topics::spec(topics::kSubmittedTopic),
                                          [this](pubsub::IDataSubscriber*, const pubsub::DataMessageEvent& event) {
                                              const auto from = wire::addressed({event.data.data(), event.data.size()});
                                              if (from && from->kind == wire::Kind::Ready)
                                              {
                                                  const std::lock_guard lock(mutex);
                                                  ready.insert(from->session);
                                              }
                                          });
        participant->CreateDataSubscriber(topics::kStepTopic, topics::spec(topics::kStepTopic),
                                          [this](pubsub::IDataSubscriber*, const pubsub::DataMessageEvent& event) {
                                              wire::StepMessage step;
                                              if (!wire::decode_step({event.data.data(), event.data.size()}, step) && step.final)
                                              {
                                                  const std::lock_guard lock(mutex);
                                                  last_words.insert(step.session);
                                              }
                                          });
    }
    ~RawHub() { participant.reset(); } // first: its handlers use the members

    /// Asks `name` (again) whether it receives commands. @returns its session once it has said so.
    std::optional<std::uint64_t> probe(const std::string& name)
    {
        std::uint64_t session = 0;
        {
            const std::lock_guard lock(mutex);
            const auto it = sessions.find(name);
            if (it == sessions.end())
            {
                return std::nullopt;
            }
            session = it->second;
            if (ready.count(session) != 0)
            {
                return session;
            }
        }
        send(static_cast<std::uint8_t>(wire::Kind::Probe), session);
        return std::nullopt;
    }
    [[nodiscard]] bool heard_last_word_of(std::uint64_t session)
    {
        const std::lock_guard lock(mutex);
        return last_words.count(session) != 0;
    }
    /// A message of `kind` (also one that no version knows) that is `session` and nothing else.
    void send(std::uint8_t kind, std::uint64_t session)
    {
        wire::Bytes bytes;
        wire::encode_session(wire::Kind::Probe, session, bytes);
        bytes[6] = kind;
        command_out->Publish(topics::span_of(bytes));
    }
};

/// A sample of `variables` values of the types RawAgent::hello() announces.
Snapshot sample_of(std::size_t variables, std::uint64_t sequence)
{
    Snapshot s{at(1ms * static_cast<int>(sequence)), sequence, {}};
    for (std::size_t i = 0; i < variables; ++i)
    {
        if (i % 3 == 0)
        {
            s.values.emplace_back(i % 2 == 0);
        }
        else if (i % 3 == 1)
        {
            s.values.emplace_back(static_cast<std::int64_t>(i * sequence));
        }
        else
        {
            s.values.emplace_back(static_cast<double>(i) + 0.5);
        }
    }
    return s;
}

/// The step messages of `sample` for `session`, of at most 2048 bytes each.
std::vector<wire::Bytes> parts_of(std::uint64_t session, const Snapshot& sample)
{
    std::vector<wire::Bytes> out;
    wire::Bytes scratch;
    wire::encode_step(session, sample.time, false, {}, {}, &sample, nullptr, wire::kMinMessageBytes, scratch,
                      [&](const wire::Bytes& m) { out.push_back(m); });
    return out;
}

} // namespace

TEST_CASE(samples_that_do_not_fit_are_dropped_and_counted)
{
    const InProcessRegistry registry;
    HubSide side(registry.uri, {"Unused"});
    static constexpr std::size_t kVariables = 600;
    RawAgent fake("Fake", registry.uri, 0x1111);
    fake.hello(kVariables);
    CHECK(eventually([&] { return side.hub.peers().size() == 1; }, 30s));
    CHECK(fake.wait_step_connected(*side.transport));
    auto& hub = side.hub;
    const auto unknown = [&] { return side.transport->stats().unknown; };
    const auto latest_sequence = [&] {
        const auto latest = hub.latest("Fake");
        return latest ? latest->sequence : std::uint64_t{0};
    };
    // Every sample of the test has the next sequence number (the hub takes only newer ones).
    std::uint64_t sequence = 0;
    const auto next_parts = [&](std::size_t variables) { return parts_of(fake.session, sample_of(variables, ++sequence)); };
    // Sends the messages and a good sample behind them, and waits for that one: what was sent
    // before it has been handled then, and none of it became the hub's sample.
    const auto refused = [&](const std::vector<wire::Bytes>& messages) {
        const std::uint64_t before = unknown();
        const std::uint64_t had = latest_sequence();
        for (const auto& m : messages)
        {
            fake.step(m);
        }
        const std::uint64_t bad = sequence;
        const Snapshot good = sample_of(kVariables, ++sequence);
        for (const auto& m : parts_of(fake.session, good))
        {
            fake.step(m);
        }
        // Never the bad one on the way (the latest goes from what it was straight to the good one).
        bool saw_bad = false;
        const bool arrived = eventually(
            [&] {
                const std::uint64_t now = latest_sequence();
                saw_bad = saw_bad || (now != had && now != good.sequence);
                return now == good.sequence;
            },
            30s);
        static_cast<void>(bad);
        return arrived && !saw_bad && hub.latest("Fake")->values == good.values && unknown() > before;
    };

    // A good sample in parts arrives whole.
    const Snapshot good = sample_of(kVariables, ++sequence);
    const auto good_parts = parts_of(fake.session, good);
    CHECK_EQ(good_parts.size(), std::size_t{3});
    for (const auto& m : good_parts)
    {
        fake.step(m);
    }
    CHECK(eventually([&] { return latest_sequence() == good.sequence; }, 30s));
    CHECK(hub.latest("Fake")->values == good.values);
    CHECK_EQ(unknown(), std::uint64_t{0});

    // Parts out of order.
    auto parts = next_parts(kVariables);
    CHECK(refused(std::vector<wire::Bytes>{parts[1], parts[0], parts[2]}));
    // A part missing in the middle.
    parts = next_parts(kVariables);
    CHECK(refused(std::vector<wire::Bytes>{parts[0], parts[2]}));
    // A part twice.
    parts = next_parts(kVariables);
    CHECK(refused(std::vector<wire::Bytes>{parts[0], parts[1], parts[1], parts[2]}));
    // Parts of two samples mixed.
    parts = next_parts(kVariables);
    const auto other = next_parts(kVariables);
    CHECK(refused(std::vector<wire::Bytes>{parts[0], other[1], parts[2]}));
    // Another number of values than the hello announced.
    CHECK(refused(next_parts(kVariables - 1)));
    CHECK(refused(next_parts(kVariables + 1)));
    // A value of another type than its variable has: a bool where a real goes (first part), a
    // real where an integer goes (last part).
    Snapshot wrong = sample_of(kVariables, ++sequence);
    wrong.values[2] = Value{true};
    CHECK(refused(parts_of(fake.session, wrong)));
    wrong = sample_of(kVariables, ++sequence);
    wrong.values[kVariables - 2] = Value{1.5};
    CHECK(refused(parts_of(fake.session, wrong)));
    // A message of a session nobody announced.
    CHECK(refused(std::vector<wire::Bytes>{parts_of(0x9999, sample_of(kVariables, ++sequence))[1]}));
    // ... also between the parts of a good sample, which it does not disturb.
    parts = next_parts(kVariables);
    const std::uint64_t undisturbed = sequence;
    const auto stranger = parts_of(0x9999, sample_of(kVariables, sequence));
    const std::uint64_t before = unknown();
    fake.step(parts[0]);
    fake.step(stranger[1]);
    fake.step(parts[1]);
    fake.step(parts[2]);
    CHECK(eventually([&] { return latest_sequence() == undisturbed; }, 30s));
    CHECK_EQ(unknown(), before + 1);
    CHECK_EQ(side.transport->stats().undecodable, std::uint64_t{0});
}

TEST_CASE(hellos_beyond_the_bounds_are_refused_and_counted)
{
    const InProcessRegistry registry;
    vehicle_sil::control_silkit::HubTransportOptions options;
    options.max_links = 4;
    HubSide side(registry.uri, {"Unused"}, 10ms, true, options);
    Hub other;
    CHECK(throws<std::invalid_argument>([&] {
        HubTransport t(other, side.controller->runtime(), vehicle_sil::control_silkit::HubTransportOptions{0});
    }));

    RawAgent flood("Flood", registry.uri, 1);
    // One participant after the other says hello under a new name and session. The first one
    // alone, until the hub has it: SIL Kit carries only what is published after the hub's
    // subscriber has found this publisher (and, with the history of 1, the last message before
    // that), and nothing waits for that when the publisher is made. Published at once, all but
    // the last of the ten could be lost, and then fewer than six are refused.
    flood.hello(3, "Name1", 101);
    CHECK(eventually([&] { return side.transport->stats().hellos == 1; }, 30s));
    for (std::uint64_t i = 2; i <= 10; ++i)
    {
        flood.hello(3, "Name" + std::to_string(i), 100 + i);
    }
    CHECK(eventually([&] { return side.transport->stats().refused_hellos == 6; }, 30s));
    CHECK_EQ(side.hub.peers().size(), std::size_t{4});
    CHECK_EQ(side.transport->links().size(), std::size_t{4});
    // Hellos of another version under more names: no more is remembered either.
    wire::Hello newer;
    newer.participant = "Newer";
    newer.session = 500;
    wire::Bytes bytes;
    std::string why;
    CHECK(wire::encode_hello(newer, bytes, why));
    bytes[4] = static_cast<std::uint8_t>(wire::kVersion + 1);
    flood.hello_out->Publish(topics::span_of(bytes));
    CHECK(eventually([&] { return side.transport->stats().refused_hellos == 7; }, 30s));
    CHECK_EQ(side.transport->links().size(), std::size_t{4});
    // A known name may come again with a new session (the participant was started anew).
    flood.hello(3, "Name2", 600);
    CHECK(eventually([&] { return side.transport->stats().hellos == 5; }, 30s));
    CHECK_EQ(side.hub.peers().size(), std::size_t{4});
    // The session number of a connected participant under another (known) name: not taken.
    flood.hello(3, "Name3", 600);
    CHECK(eventually([&] { return side.transport->stats().refused_hellos == 8; }, 30s));

    // The largest hello there is, announcing more variables than a hello may have, again and
    // again: each is refused when it is decoded, and nothing is kept.
    wire::Bytes huge = bytes;
    huge[4] = static_cast<std::uint8_t>(wire::kVersion);
    huge.resize(8 + 4 + 5 + 8 + 1 + 8 + 8 + 4);
    for (const std::uint8_t b : {0x40, 0x0D, 0x03, 0x00}) // 200000 variables
    {
        huge.push_back(b);
    }
    huge.resize(wire::kMaxHelloBytes, 0);
    const auto undecodable = side.transport->stats().undecodable;
    for (int i = 0; i < 20; ++i)
    {
        flood.hello_out->Publish(topics::span_of(huge));
    }
    CHECK(eventually([&] { return side.transport->stats().undecodable == undecodable + 20; }, 60s));
    CHECK_EQ(side.hub.peers().size(), std::size_t{4});
    for (const auto& peer : side.hub.peers())
    {
        CHECK_EQ(peer.schema.size(), std::size_t{3});
    }
}

TEST_CASE(a_participant_started_anew_after_it_failed_is_connected_again)
{
    const InProcessRegistry registry;
    HubSide side(registry.uri, {"Unused"});
    auto& hub = side.hub;
    const auto connected = [&] {
        const auto peers = hub.peers();
        return peers.size() == 1 && peers[0].connected;
    };
    for (int round = 0; round < 5; ++round)
    {
        // A process with a running lifecycle and an agent ...
        // From the second round on the name was in use a moment ago (RawAgent waits for it).
        auto first = std::make_unique<RawAgent>("Crash", registry.uri, 1000 + 2 * static_cast<std::uint64_t>(round));
        auto* lifecycle = first->participant->CreateLifecycleService({orch::OperationMode::Autonomous});
        first->hello(3);
        auto done = lifecycle->StartLifecycle();
        CHECK(eventually(connected, 30s));
        CHECK(eventually([&] { return is_running(side.controller->runtime().peer_status("Crash")); }, 30s));
        // ... disappears without a word: its connection ends (the hub saw the Error) ...
        first.reset();
        CHECK(eventually([&] { return !connected(); }, 30s));
        CHECK(side.controller->runtime().peer_status("Crash").state == orch::ParticipantState::Error);
        // ... and is started anew under its name. Its hello comes before any lifecycle state of
        // the new process: what the hub knows of "Crash" then is still the old Error.
        const auto anew = std::make_unique<RawAgent>("Crash", registry.uri, 1001 + 2 * static_cast<std::uint64_t>(round));
        RawAgent& second = *anew;
        second.answers.store(true);
        second.hello(3);
        CHECK(eventually(connected, 30s));
        std::this_thread::sleep_for(50ms);
        CHECK(connected()); // and stays
        auto* again = second.participant->CreateLifecycleService({orch::OperationMode::Autonomous});
        auto done_again = again->StartLifecycle();
        CHECK(eventually([&] { return is_running(side.controller->runtime().peer_status("Crash")); }, 30s));
        CHECK(connected());
        // A write reaches it once it is seen running and has answered the probe.
        CHECK(eventually(
            [&] {
                const auto links = side.transport->links();
                return links.size() == 1 && links[0].ready;
            },
            30s));
        const std::uint64_t seq = hub.write(OperationRequest{{{"Crash", "v1", Value{std::int64_t{1}}}}});
        CHECK(hub.wait_queued(seq, 200ms) == std::nullopt); // sent: the hand-made agent does not answer commands
        check_status(*hub.operation(seq), "Crash", TargetStatus::Sent);
        again->Stop("round over");
        CHECK(done_again.wait_for(scaled_timeout(30s)) == std::future_status::ready);
        // Its lifecycle has ended in order and it says no last word: writes are refused once the
        // controller has seen the end (the hub decides by what the controller saw, which comes a
        // moment after the participant's own end).
        CHECK(eventually([&] { return has_finished(side.controller->runtime().peer_status("Crash")); }, 30s));
        const std::uint64_t late = hub.write(OperationRequest{{{"Crash", "v1", Value{std::int64_t{2}}}}});
        check_status(settled(hub.wait_done(late, scaled_timeout(30s)), late, "a write after Crash ended"), "Crash", TargetStatus::Invalid);
    }
}

// What bounds the end of an ECU: no hub (no wait), a hub that does not answer (the whole wait,
// and no longer), and being told not to wait.
TEST_CASE(an_agent_waits_for_the_answer_to_its_last_word_no_longer_than_it_is_told)
{
    const InProcessRegistry registry;
    const auto real_time = [&](const std::string& name, std::chrono::milliseconds wait) {
        auto ecu = std::make_unique<TestEcu>(name, registry.uri, EcuOptions{.virtual_time = false, .last_word_wait = wait});
        ecu->peer->start(30s);
        return ecu;
    };
    /// How long the transport's destructor takes, after the ECU was stopped.
    const auto end_of = [](TestEcu& ecu) {
        ecu.peer->stop("the test ECU ends");
        const auto began = Wall::now();
        ecu.transport.reset();
        return Wall::now() - began;
    };
    CHECK(throws_with<std::invalid_argument>([&] { TestEcu bad("Bad", registry.uri, {.last_word_wait = -1ms}); },
                                             "last_word_wait must not be negative"));

    // No hub has ever spoken to it: nobody would answer, and nothing waits for it.
    {
        const auto alone = real_time("Alone", 60s);
        CHECK(end_of(*alone) < 30s);
    }

    // A hub that asks it whether it receives commands, as every hub does, and never answers a
    // last word, as a hub of an earlier version: the whole wait, then the end as before.
    RawHub old(registry.uri);
    {
        const auto a = real_time("A", 400ms);
        std::optional<std::uint64_t> session;
        CHECK(eventually([&] { return (session = old.probe("A")).has_value(); }, 30s));
        CHECK_EQ(*session, a->transport->session());
        // Before its last word, an answer to it means nothing (and does not end the wait later),
        // nor does a kind that this version does not know: counted, nothing else.
        const auto undecodable = a->transport->stats().undecodable;
        old.send(static_cast<std::uint8_t>(wire::Kind::LastWordReceived), *session);
        old.send(static_cast<std::uint8_t>(wire::Kind::LastWordReceived) + 1, *session);
        CHECK(eventually([&] { return a->transport->stats().undecodable == undecodable + 2; }, 30s));
        // Nor does the answer to another agent's last word, which every agent receives.
        std::thread other([&] {
            static_cast<void>(eventually([&] { return old.heard_last_word_of(*session); }, 30s));
            old.send(static_cast<std::uint8_t>(wire::Kind::LastWordReceived), *session + 1);
        });
        const auto took = end_of(*a);
        other.join();
        CHECK(took >= 400ms);
        CHECK(took < 30s);
        // The participant is still there: its last word arrives.
        CHECK(eventually([&] { return old.heard_last_word_of(*session); }, 30s));
    }
    // Told not to wait.
    {
        const auto b = real_time("B", 0ms);
        CHECK(eventually([&] { return old.probe("B").has_value(); }, 30s));
        CHECK(end_of(*b) < 30s);
    }
    // The answer ends the wait.
    {
        const auto c = real_time("C", 120s);
        std::optional<std::uint64_t> session;
        CHECK(eventually([&] { return (session = old.probe("C")).has_value(); }, 30s));
        std::thread answers([&] {
            // Once its last word is there (not before: an earlier answer is not one).
            static_cast<void>(eventually([&] { return old.heard_last_word_of(*session); }, 60s));
            old.send(static_cast<std::uint8_t>(wire::Kind::LastWordReceived), *session);
        });
        const auto took = end_of(*c);
        answers.join();
        CHECK(took < 100s);
    }
}

// The hub's side of the answer, with an agent made by hand that takes no notice of it (as an
// agent of an earlier version): the connection ends as it always did. The agents subscribe to
// their groups' commands only, as an AgentTransport does (neither in group 0): an answer reaches
// a connected session and one that has ended on its group's publisher, and one that never said
// hello on the publisher that reaches every agent.
TEST_CASE(a_last_word_is_answered_also_for_a_session_that_has_ended_or_was_never_connected)
{
    const InProcessRegistry registry;
    HubSide side(registry.uri, {"Unused"});
    RawAgent agent(name_in_group("Old", 0, false), registry.uri, 55, true);
    RawAgent never(name_in_group("Never", 0, false), registry.uri, 56, true);
    agent.answers.store(true);
    // What the hub's side shows at the moment the answer arrives (in the agent's receive handler:
    // an AgentTransport's destructor returns from there on): the connection has ended by then.
    std::atomic<int> ended_when_answered{0};
    std::atomic<int> connected_when_answered{0};
    agent.on_last_word_answer = [&] {
        ended_when_answered += side.transport->links().at(0).state == LinkState::Ended ? 1 : 0;
        connected_when_answered += side.hub.peers().at(0).connected ? 1 : 0;
    };
    agent.hello(3);
    side.wait_ready({agent.name});
    CHECK(agent.wait_step_connected(*side.transport));
    const auto last_word = [](std::uint64_t session) {
        wire::Bytes scratch;
        wire::Bytes out;
        wire::encode_step(session, at(0ms), true, {}, {}, nullptr, nullptr, wire::kMaxMessageBytes, scratch,
                          [&](const wire::Bytes& m) { out = m; });
        return out;
    };
    agent.step(last_word(55));
    CHECK(eventually([&] { return agent.last_word_answers.load() == 1; }, 30s));
    // Answered after the connection was ended, not before.
    CHECK_EQ(ended_when_answered.load(), 1);
    CHECK_EQ(connected_when_answered.load(), 0);
    CHECK(side.transport->links().at(0).state == LinkState::Ended);
    CHECK(!side.hub.peers().at(0).connected);
    CHECK_EQ(side.transport->stats().last_words, std::uint64_t{1});
    // Said again, for the session that has ended: answered again.
    agent.step(last_word(55));
    CHECK(eventually([&] { return agent.last_word_answers.load() == 2; }, 30s));
    CHECK_EQ(side.transport->stats().unknown, std::uint64_t{0});
    // Of a session that never said hello: answered too (and counted as a message nobody knows).
    never.step(last_word(56));
    CHECK(eventually([&] { return never.last_word_answers.load() == 1; }, 30s));
    CHECK_EQ(side.transport->stats().last_words, std::uint64_t{3});
    CHECK_EQ(side.transport->stats().unknown, std::uint64_t{1});
    CHECK_EQ(agent.last_word_answers.load(), 2);
}

TEST_CASE(a_write_to_an_agent_that_has_not_said_it_receives_commands_is_refused_at_once)
{
    const InProcessRegistry registry;
    HubSide side(registry.uri, {"Unused"});
    auto& hub = side.hub;
    RawAgent quiet("Quiet", registry.uri, 77);
    quiet.hello(3);
    CHECK(eventually([&] { return hub.peers().size() == 1; }, 30s));
    // It is asked whether it receives commands (with its hello, and with what it sends).
    CHECK(eventually([&] { return quiet.probes.load() >= 1; }, 30s));
    CHECK(quiet.wait_step_connected(*side.transport));
    for (std::uint64_t i = 1; i <= 20; ++i)
    {
        for (const auto& m : parts_of(quiet.session, sample_of(3, i)))
        {
            quiet.step(m);
        }
    }
    CHECK(eventually([&] { return quiet.probes.load() >= 3; }, 30s));
    CHECK(!side.transport->links().at(0).ready);
    // No answer yet: the write is not sent into the void, and nothing stays open.
    const std::uint64_t early = hub.write(OperationRequest{{{"Quiet", "v1", Value{std::int64_t{1}}}}});
    const auto refused = hub.wait_done(early, scaled_timeout(30s));
    CHECK(refused.has_value());
    check_status(*refused, "Quiet", TargetStatus::Invalid);
    // wait_for_hellos() does not count it as connected either.
    const HelloReport waiting = side.transport->wait_for_hellos({"Quiet"}, Wall::now() + 200ms);
    CHECK(waiting.missing == std::vector<std::string>{"Quiet"});
    CHECK(waiting.connected.empty());

    quiet.answers.store(true);
    const HelloReport there = side.transport->wait_for_hellos({"Quiet"}, Wall::now() + 30s);
    CHECK(there.connected == std::vector<std::string>{"Quiet"});
    CHECK(side.transport->links().at(0).ready);
    const std::uint64_t sent = hub.write(OperationRequest{{{"Quiet", "v1", Value{std::int64_t{1}}}}});
    CHECK(hub.wait_queued(sent, 200ms) == std::nullopt);
    check_status(*hub.operation(sent), "Quiet", TargetStatus::Sent);
    // A ready message of a session nobody announced is counted, not taken.
    const auto unknown = side.transport->stats().unknown;
    wire::Bytes bytes;
    wire::encode_session(wire::Kind::Ready, 4242, bytes);
    quiet.submitted_out->Publish(topics::span_of(bytes));
    CHECK(eventually([&] { return side.transport->stats().unknown == unknown + 1; }, 30s));
}

// An agent reads only its own version: a probe or a command for it in an older or a newer
// version is not answered (nor taken for one of another agent: it cannot be read that far).
TEST_CASE(an_agent_does_not_answer_what_is_written_to_it_in_another_version)
{
    const InProcessRegistry registry;
    RawHub hub(registry.uri);
    TestEcu a("A", registry.uri, {.virtual_time = false, .last_word_wait = 0ms});
    a.peer->start();
    const std::uint64_t session = a.transport->session();
    const auto in_version = [](wire::Bytes bytes, std::uint16_t version) {
        bytes[4] = static_cast<std::uint8_t>(version);
        bytes[5] = static_cast<std::uint8_t>(version >> 8);
        return bytes;
    };
    wire::Bytes probe;
    wire::encode_session(wire::Kind::Probe, session, probe);
    wire::Bytes command;
    CHECK(wire::encode_command(wire::CommandMessage{session, Command{1, {{"cmd", Value{std::int64_t{5}}}}, {}, {}}}, command));
    // Until the probes arrive at all (the subscriptions of the two directions are made one by
    // one): a probe for another agent, in this version.
    wire::Bytes elsewhere;
    wire::encode_session(wire::Kind::Probe, session + 1, elsewhere);
    CHECK(eventually(
        [&] {
            hub.command_out->Publish(topics::span_of(elsewhere));
            return a.transport->stats().ignored >= 1;
        },
        30s));
    CHECK_EQ(a.transport->stats().undecodable, std::uint64_t{0});
    std::uint64_t undecodable = 0;
    for (const std::uint16_t version : {std::uint16_t{wire::kVersion - 1}, std::uint16_t{wire::kVersion + 1}})
    {
        hub.command_out->Publish(topics::span_of(in_version(probe, version)));
        hub.command_out->Publish(topics::span_of(in_version(command, version)));
        undecodable += 2;
        CHECK(eventually([&] { return a.transport->stats().undecodable == undecodable; }, 30s));
    }
    CHECK_EQ(a.transport->stats().commands, std::uint64_t{0});
    {
        const std::lock_guard lock(hub.mutex);
        CHECK(hub.ready.empty());
    }
    // In its own version: answered.
    CHECK(eventually([&] { return hub.probe("A").has_value(); }, 30s));
    a.end();
}

// The group is part of what a hub and an agent of different builds (and machines) must agree on:
// a change of the hash would make them miss each other's commands.
TEST_CASE(the_group_of_a_participant_is_a_fixed_hash_of_its_name)
{
    CHECK_EQ(topics::command_group("A"), std::size_t{7});
    CHECK_EQ(topics::command_group("B"), std::size_t{14});
    CHECK_EQ(topics::command_group("ECU1"), std::size_t{4});
    CHECK_EQ(topics::command_group(""), std::size_t{25});
    // Names that differ in case alone fall into different groups.
    CHECK_EQ(topics::command_group("Engine"), std::size_t{26});
    CHECK_EQ(topics::command_group("engine"), std::size_t{30});
    CHECK_EQ(topics::command_group("ENGINE"), std::size_t{17});
}

// A probe or a command goes to the agents of its target's group only. Agents of one group still
// receive each other's and drop them; the commands of one agent arrive in the order written.
TEST_CASE(a_command_reaches_the_agents_of_its_group_only_and_in_the_order_written)
{
    const InProcessRegistry registry;
    HubSide side(registry.uri, {"Unused"});
    auto& hub = side.hub;
    const std::string a_name = "A";
    const std::size_t group = topics::command_group(a_name);
    RawAgent a(a_name, registry.uri, 101, true);
    RawAgent b(name_in_group("B", group, false), registry.uri, 102, true); // another group
    RawAgent c(name_in_group("C", group, true), registry.uri, 103, true);  // the group of A
    for (RawAgent* agent : {&a, &b, &c})
    {
        agent->answers.store(true);
        agent->hello(3);
    }
    side.wait_ready({a.name, b.name, c.name});
    constexpr int kWrites = 30;
    std::map<std::string, std::vector<std::uint64_t>> written;
    for (int i = 1; i <= kWrites; ++i)
    {
        for (RawAgent* agent : {&a, &b, &c})
        {
            const std::uint64_t seq = hub.write(OperationRequest{{{agent->name, "v1", Value{std::int64_t{i}}}}});
            check_status(*hub.operation(seq), agent->name, TargetStatus::Sent);
            written[agent->name].push_back(seq);
        }
    }
    for (RawAgent* agent : {&a, &b, &c})
    {
        CHECK(eventually([&] { return agent->commands_so_far().size() == kWrites; }, 30s));
        std::vector<std::uint64_t> arrived;
        for (const auto& bytes : agent->commands_so_far())
        {
            wire::CommandMessage command;
            CHECK(!wire::decode_command(bytes, command));
            arrived.push_back(command.command.seq);
        }
        CHECK(arrived == written[agent->name]);
    }
    // B heard nothing of A and C (not even their probes); A and C heard each other's commands.
    CHECK_EQ(b.others.load(), 0);
    CHECK(a.others.load() >= kWrites);
    CHECK(c.others.load() >= kWrites);
}

// The same with the agents' own transports: an ECU of another group never sees a command for A,
// one of A's group sees and ignores each.
TEST_CASE(an_agent_transport_receives_the_commands_of_its_group_only)
{
    const InProcessRegistry registry;
    HubSide side(registry.uri, {"Unused"});
    auto& hub = side.hub;
    const std::size_t group = topics::command_group("A");
    TestEcu a("A", registry.uri, EcuOptions{.virtual_time = false});
    TestEcu other(name_in_group("Other", group, false), registry.uri, EcuOptions{.virtual_time = false});
    TestEcu same(name_in_group("Same", group, true), registry.uri, EcuOptions{.virtual_time = false});
    for (TestEcu* ecu : {&a, &other, &same})
    {
        ecu->peer->start(30s);
    }
    side.wait_ready({a.name, other.name, same.name});
    const auto same_before = same.transport->stats().ignored;
    constexpr int kWrites = 5;
    for (int i = 1; i <= kWrites; ++i)
    {
        const std::uint64_t seq = hub.write(OperationRequest{{{"A", "cmd", Value{std::int64_t{i}}}}});
        check_status(settled(hub.wait_done(seq, scaled_timeout(30s)), seq, "a write to A"), "A", TargetStatus::Applied);
    }
    CHECK_EQ(a.transport->stats().commands, std::uint64_t{kWrites});
    CHECK(eventually([&] { return same.transport->stats().ignored >= same_before + kWrites; }, 30s));
    // A write to `other` itself after them: its connection delivers in order, so a command for A
    // that had gone there would have arrived before this one.
    const std::uint64_t fence = hub.write(OperationRequest{{{other.name, "cmd", Value{std::int64_t{1}}}}});
    check_status(settled(hub.wait_done(fence, scaled_timeout(30s)), fence, "a write to " + other.name), other.name,
                 TargetStatus::Applied);
    CHECK_EQ(other.transport->stats().ignored, std::uint64_t{0});
    CHECK_EQ(other.transport->stats().commands, std::uint64_t{1});
}

// Which write a refusal is about travels as a number; the reason is never read for it.
TEST_CASE(the_write_a_refusal_is_about_travels_as_a_number_and_the_reason_is_not_read)
{
    const InProcessRegistry registry;
    HubSide side(registry.uri, {"Unused"});
    auto& hub = side.hub;
    RawAgent agent("Agent", registry.uri, 0x0202);
    agent.answers.store(true);
    agent.hello(3);
    side.wait_ready({"Agent"});
    // A refusal of the second write of the command, named in the reason.
    const auto refuse = [&](std::optional<std::uint32_t> failed_write) {
        const std::size_t before = agent.commands_so_far().size();
        const std::uint64_t seq = hub.write(OperationRequest{{{agent.name, "v1", Value{std::int64_t{1}}}, {agent.name, "v2", Value{0.5}}}});
        if (!eventually([&] { return agent.commands_so_far().size() == before + 1; }, 30s))
        {
            throw vehicle_sil::unit::Failure("the command did not arrive at " + agent.name);
        }
        wire::CommandMessage command;
        if (wire::decode_command(agent.commands_so_far().back(), command))
        {
            throw vehicle_sil::unit::Failure("the command for " + agent.name + " cannot be read");
        }
        agent.submitted(wire::SubmittedMessage{agent.session, command.command.seq,
                                               SubmitResult{SubmitStatus::Invalid, "v2: out of range", failed_write}});
        const OperationResult done = settled(hub.wait_done(seq, scaled_timeout(30s)), seq, "the refused write to " + agent.name);
        check_status(done, agent.name, TargetStatus::Invalid);
        return target(done, agent.name);
    };
    const TargetResult said = refuse(1);
    CHECK(said.failed_write == std::optional<std::uint32_t>{1});
    CHECK(said.applied_writes == std::optional<std::uint32_t>{0});
    CHECK(!refuse(std::nullopt).failed_write.has_value());
    CHECK_EQ(side.transport->stats().undecodable, std::uint64_t{0});
}

namespace {

/// A participant that only listens to the step messages and notes the parts of the availability
/// of `name`'s session, and the time of its first and last step message (it never asks whether
/// the agent receives commands).
struct AvailabilityListener
{
    struct Part
    {
        SimTime time;
        std::uint64_t version = 0;
        std::vector<Availability> states;
    };
    std::mutex mutex;
    std::optional<std::uint64_t> session;         ///< guarded by mutex: from the hello
    std::vector<Part> parts;                      ///< guarded by mutex
    std::optional<SimTime> first_step, last_step; ///< guarded by mutex
    std::unique_ptr<SilKit::IParticipant> participant;

    AvailabilityListener(const std::string& uri, const std::string& name)
    {
        participant = vehicle_sil::create_participant(
            SilKit::Config::ParticipantConfigurationFromString(vehicle_sil::default_participant_configuration(uri)), "Listener",
            uri, 30s);
        participant->CreateDataSubscriber(topics::kHelloTopic, topics::spec(topics::kHelloTopic),
                                          [this, name](pubsub::IDataSubscriber*, const pubsub::DataMessageEvent& event) {
                                              wire::Hello hello;
                                              if (!wire::decode_hello({event.data.data(), event.data.size()}, hello) &&
                                                  hello.participant == name)
                                              {
                                                  const std::lock_guard lock(mutex);
                                                  session = hello.session;
                                              }
                                          });
        participant->CreateDataSubscriber(topics::kStepTopic, topics::spec(topics::kStepTopic),
                                          [this](pubsub::IDataSubscriber*, const pubsub::DataMessageEvent& event) {
                                              wire::StepMessage step;
                                              if (wire::decode_step({event.data.data(), event.data.size()}, step))
                                              {
                                                  return;
                                              }
                                              const std::lock_guard lock(mutex);
                                              if (session != step.session)
                                              {
                                                  return;
                                              }
                                              if (!first_step)
                                              {
                                                  first_step = step.time;
                                              }
                                              last_step = step.time;
                                              if (step.has_availability)
                                              {
                                                  parts.push_back({step.time, step.availability.version, step.availability.states});
                                              }
                                          });
    }
    ~AvailabilityListener() { participant.reset(); } // first: its handlers use the members

    [[nodiscard]] std::vector<Part> so_far()
    {
        const std::lock_guard lock(mutex);
        return parts;
    }

    /// The step time from the first step message heard to the last.
    [[nodiscard]] SimDuration heard_for()
    {
        const std::lock_guard lock(mutex);
        return first_step ? *last_step - *first_step : SimDuration::zero();
    }
};

} // namespace

// The agent says the availability of its variables again each second of its steps' time, also
// when nothing changed and nobody asked: a hub whose subscription to the steps came up late gets
// it all the same. (A real-time peer: the step time is all it counts, as for virtual time.)
TEST_CASE(the_availability_is_said_again_each_second_of_step_time)
{
    const InProcessRegistry registry;
    TestEcu real("Real", registry.uri, EcuOptions{.virtual_time = false, .inactive_from_step = 3});
    real.peer->start(30s);
    CHECK(eventually([&] { return real.made_inactive.load(); }, 30s));
    AvailabilityListener listener(registry.uri, "Real");
    CHECK(eventually([&] { return listener.so_far().size() >= 2; }, 30s));
    const auto parts = listener.so_far();
    for (const auto& part : parts)
    {
        // "cmd" is the first variable after ecu.connected; the others do not report.
        CHECK_EQ(part.version, std::uint64_t{1});
        CHECK_EQ(part.states.size(), real.peer->agent().schema().size());
        CHECK(part.states.at(1) == Availability::Inactive);
        CHECK(part.states.at(0) == Availability::Active);
    }
    // Not more often than once a second of step time, when nothing changes.
    for (std::size_t i = 1; i < parts.size(); ++i)
    {
        CHECK(parts[i].time - parts[i - 1].time >= 1s);
    }
    real.end();
}

// An agent none of whose variables reports its availability sends no part of it: not at the
// start, not when a probe is answered, and not each second of step time. (A hub drops such a
// part, so only the step messages themselves show it.)
TEST_CASE(an_agent_without_a_variable_that_reports_sends_no_availability)
{
    const InProcessRegistry registry;
    TestEcu silent("Silent", registry.uri, EcuOptions{.virtual_time = false});
    AvailabilityListener listener(registry.uri, "Silent");
    silent.peer->start(30s);
    HubSide side(registry.uri, {"A"}, 10ms, false); // probes the agent
    TestEcu a("A", registry.uri);
    start_together(*side.controller, {a.peer.get()});
    side.wait_ready({"Silent"}); // the probe was answered
    const SimDuration before = listener.heard_for();
    CHECK(eventually([&] { return listener.heard_for() > before + 2s; }, 30s));
    CHECK(listener.so_far().empty());
    side.controller->stop("done");
    silent.end();
    a.end();
}

// A hub that comes after the ECU changed the availability of a variable gets the state it has now.
TEST_CASE(a_hub_that_comes_late_gets_the_availability_the_ecu_has_now)
{
    const InProcessRegistry registry;
    auto real = std::make_unique<TestEcu>("Real", registry.uri, EcuOptions{.virtual_time = false, .inactive_from_step = 3});
    real->peer->start(30s);
    CHECK(eventually([&] { return real->made_inactive.load(); }, 30s));

    HubSide side(registry.uri, {"A"}, 10ms, false);
    auto sub = side.hub.subscribe(SubscriptionOptions{.events = false, .operations = false, .availability = true});
    TestEcu a("A", registry.uri);
    start_together(*side.controller, {a.peer.get()});
    std::optional<AvailabilityUpdate> last;
    CHECK(eventually(
        [&] {
            for (const auto& u : sub->poll(0, 0ms))
            {
                if (const auto* got = std::get_if<AvailabilityUpdate>(&u); got != nullptr && got->peer == "Real")
                {
                    last = *got;
                }
            }
            return last && last->states.size() > 1 && last->states.at(1) == Availability::Inactive;
        },
        30s));
    // "A" reports nothing, and a write to the Inactive variable takes effect.
    CHECK(last->incarnation == side.hub.peers().at(0).incarnation || last->incarnation == side.hub.peers().at(1).incarnation);
    side.wait_ready({"Real"});
    const std::uint64_t seq = side.hub.write(OperationRequest{{{"Real", "cmd", Value{std::int64_t{5}}}}});
    check_status(settled(side.hub.wait_done(seq, scaled_timeout(30s)), seq, "a write to an Inactive variable"), "Real",
                 TargetStatus::Applied);
    side.controller->stop("done");
    real->end();
    a.end();
}

TEST_CASE(stats_snapshots_are_consistent_under_concurrent_reads_and_shutdown)
{
    const InProcessRegistry registry;
    HubSide side(registry.uri, {"A", "B", "C"}, 1ms);
    TestEcu a("A", registry.uri, EcuOptions{.step = 1ms, .sample_period = 1ms});
    TestEcu b("B", registry.uri, EcuOptions{.step = 1ms, .sample_period = 1ms});
    TestEcu c("C", registry.uri, EcuOptions{.step = 1ms, .sample_period = 1ms});

    std::atomic<std::uint64_t> reads{0};
    std::atomic<bool> invariant_failed{false};
    std::string failure_detail;
    std::mutex detail_mutex;

    auto record_failure = [&](const std::string& msg) {
        if (!invariant_failed.exchange(true))
        {
            const std::lock_guard lock(detail_mutex);
            failure_detail = msg;
        }
    };

    std::atomic<std::size_t> final_reads{0};
    std::jthread reader([&](const std::stop_token& stop) {
        vehicle_sil::control_silkit::HubTransportStats prev{};
        for (;;)
        {
            // Read stop before stats() so that after the simulation and peers end, the reader
            // completes one final stats() observation before exiting.
            const bool final_read = stop.stop_requested();
            const vehicle_sil::control_silkit::HubTransportStats s = side.transport->stats();
            reads.fetch_add(1, std::memory_order_relaxed);
            if (s.handler_time < 0ns || s.max_handler_time < 0ns)
            {
                record_failure("negative handler time");
                break;
            }
            if (s.max_handler_time > s.handler_time)
            {
                record_failure("max_handler_time > handler_time");
                break;
            }
            if (s.messages > s.handler_calls || s.hellos > s.handler_calls)
            {
                record_failure("messages or hellos exceeded handler_calls");
                break;
            }
            if (s.handler_calls == 0 && (s.bytes != 0 || s.messages != 0 || s.hellos != 0 || s.last_words != 0 ||
                                         s.handler_time != 0ns || s.max_handler_time != 0ns))
            {
                record_failure("non-zero counter while handler_calls == 0");
                break;
            }
            if (s.messages < prev.messages || s.bytes < prev.bytes || s.handler_calls < prev.handler_calls ||
                s.handler_time < prev.handler_time || s.max_handler_time < prev.max_handler_time ||
                s.hellos < prev.hellos || s.last_words < prev.last_words)
            {
                record_failure("counter regressed across snapshots");
                break;
            }
            prev = s;
            if (final_read)
            {
                final_reads.fetch_add(1, std::memory_order_relaxed);
                break;
            }
        }
    });

    start_together(*side.controller, {a.peer.get(), b.peer.get(), c.peer.get()});
    side.wait_ready({"A", "B", "C"});
    CHECK(side.controller->wait_until_paused(scaled_timeout(20s)).has_value());
    side.controller->run_until(at(100ms));
    CHECK(side.controller->wait_until_paused(scaled_timeout(20s)).has_value());
    side.controller->stop("done");
    a.end();
    b.end();
    c.end();

    reader.request_stop();
    reader.join();

    if (invariant_failed.load())
    {
        const std::lock_guard lock(detail_mutex);
        std::fprintf(stderr, "concurrent stats() invariant failed: %s\n", failure_detail.c_str());
    }
    CHECK(!invariant_failed.load());
    CHECK(reads.load() > 0);
    CHECK_EQ(final_reads.load(), std::size_t{1});
    const vehicle_sil::control_silkit::HubTransportStats final_stats = side.transport->stats();
    CHECK(final_stats.hellos >= 3);
    CHECK(final_stats.last_words >= 3);
    CHECK(final_stats.messages > 0);
    CHECK(final_stats.bytes > 0);
    CHECK(final_stats.handler_calls >= final_stats.messages + final_stats.hellos);
    CHECK(final_stats.handler_time >= final_stats.max_handler_time);
    CHECK(final_stats.max_handler_time >= 0ns);
}

TEST_CASE(agent_transport_sends_initial_availability_on_step_zero_before_probe)
{
    struct StepSeen
    {
        SimTime time;
        bool has_availability = false;
        std::uint64_t version = 0;
        std::vector<Availability> states;
    };
    std::mutex mutex;
    std::vector<StepSeen> seen;

    const InProcessRegistry registry;
    SimulationControllerOptions opts;
    opts.registry_uri = registry.uri;
    opts.required_participants = {"InitAvail"};
    opts.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
    opts.shutdown_timeout = 2000ms;
    SimulationController controller(std::move(opts));
    // Subscribe directly to kStepTopic without HubTransport so no Probe is ever sent.
    controller.runtime().participant().CreateDataSubscriber(
        topics::kStepTopic, topics::spec(topics::kStepTopic),
        [&](pubsub::IDataSubscriber*, const pubsub::DataMessageEvent& event) {
            wire::StepMessage step;
            if (wire::decode_step({event.data.data(), event.data.size()}, step))
            {
                return;
            }
            const std::lock_guard lock(mutex);
            seen.push_back({step.time, step.has_availability, step.availability.version, step.availability.states});
        });

    TestEcu ecu("InitAvail", registry.uri, EcuOptions{.step = 10ms, .inactive_from_step = 10});
    start_together(controller, {ecu.peer.get()});
    CHECK(controller.wait_until_paused(scaled_timeout(20s)).has_value());
    controller.run_until(at(20ms));
    CHECK(controller.wait_until_paused(scaled_timeout(20s)).has_value());
    controller.stop("done");
    ecu.end();

    const std::lock_guard lock(mutex);
    bool saw_step0_avail = false;
    bool saw_step10 = false;
    for (const auto& s : seen)
    {
        if (s.time == at(0ms) && s.has_availability)
        {
            saw_step0_avail = true;
            CHECK_EQ(s.version, std::uint64_t{0});
            CHECK(s.states.size() >= std::size_t{2});
            CHECK(s.states.at(1) == Availability::Unknown);
        }
        if (s.time == at(10ms))
        {
            saw_step10 = true;
            CHECK(!s.has_availability); // unchanged and within 1 s resend interval
        }
    }
    CHECK(saw_step0_avail);
    CHECK(saw_step10);
}

TEST_CASE(hub_transport_assembles_multipart_availability_and_discards_incomplete)
{
    std::mutex tap_mutex;
    std::vector<std::pair<std::string, std::shared_ptr<const AvailabilitySnapshot>>> snapshots;
    const InProcessRegistry registry;
    HubSide side(registry.uri, {"Unused"});
    static constexpr std::size_t kVariables = 2500;

    side.hub.set_availability_tap([&](const std::string& participant, const std::string&,
                                      const std::shared_ptr<const AvailabilitySnapshot>& snap) {
        const std::lock_guard lock(tap_mutex);
        snapshots.emplace_back(participant, snap);
    });
    const auto snapshot_count = [&](const std::string& peer) {
        const std::lock_guard lock(tap_mutex);
        std::size_t n = 0;
        for (const auto& [p, _] : snapshots)
        {
            n += (p == peer) ? 1 : 0;
        }
        return n;
    };
    const auto last_snapshot = [&](const std::string& peer) -> std::shared_ptr<const AvailabilitySnapshot> {
        const std::lock_guard lock(tap_mutex);
        for (auto it = snapshots.rbegin(); it != snapshots.rend(); ++it)
        {
            if (it->first == peer)
            {
                return it->second;
            }
        }
        return nullptr;
    };
    const auto encode_avail_parts = [&](std::uint64_t session, SimTime time, std::uint64_t version, Availability state,
                                        bool final = false) {
        std::vector<Availability> states(kVariables, state);
        wire::AvailabilityView view{version, states};
        std::vector<wire::Bytes> out;
        wire::Bytes scratch;
        wire::encode_step(session, time, final, {}, {}, nullptr, &view, wire::kMinMessageBytes, scratch,
                          [&](const wire::Bytes& m) { out.push_back(m); });
        CHECK(out.size() >= std::size_t{2});
        return out;
    };
    const auto encode_values_parts = [&](std::uint64_t session, SimTime time, std::uint64_t seq) {
        Snapshot s = sample_of(kVariables, seq);
        s.time = time;
        std::vector<wire::Bytes> out;
        wire::Bytes scratch;
        wire::encode_step(session, time, false, {}, {}, &s, nullptr, wire::kMaxMessageBytes, scratch,
                          [&](const wire::Bytes& m) { out.push_back(m); });
        return out;
    };
    const auto unknown = [&] { return side.transport->stats().unknown; };

    // 1) Multi-part assembly, missing trailing part followed by value-only next step,
    //    new part.first == 0 abort, and final = true multi-part completion.
    {
        RawAgent fake("FakeAvail", registry.uri, 0x3101);
        fake.hello(kVariables, {}, 0, /*reporting=*/true);
        CHECK(eventually([&] { return side.hub.peers().size() == 1; }, 30s));
        CHECK(fake.wait_step_connected(*side.transport));

        // 1a) Complete multi-part split assembly at 10 ms.
        const std::uint64_t unknown_before = unknown();
        for (const auto& m : encode_avail_parts(fake.session, at(10ms), 1, Availability::Active))
        {
            fake.step(m);
        }
        CHECK(eventually([&] { return snapshot_count("FakeAvail") == 1; }, 30s));
        const auto s1 = last_snapshot("FakeAvail");
        CHECK(s1 != nullptr);
        CHECK(s1->time == at(10ms));
        CHECK_EQ(s1->version, std::uint64_t{1});
        CHECK_EQ(s1->states.size(), kVariables);
        CHECK(s1->states.front() == Availability::Active && s1->states.back() == Availability::Active);
        CHECK_EQ(unknown(), unknown_before);

        // 1b) Missing trailing part at 30 ms followed by value-only step (has_availability == false) at 40 ms:
        //     on_step start detects step.time != partial_states_time, discards partial, and increments unknown.
        const auto partial30 = encode_avail_parts(fake.session, at(30ms), 2, Availability::Inactive);
        fake.step(partial30.front());
        for (const auto& m : encode_values_parts(fake.session, at(40ms), 1))
        {
            fake.step(m);
        }
        CHECK(eventually(
            [&] {
                const auto latest = side.hub.latest("FakeAvail");
                return latest != nullptr && latest->time == at(40ms);
            },
            30s));
        CHECK_EQ(unknown(), unknown_before + 1);
        CHECK_EQ(snapshot_count("FakeAvail"), std::size_t{1});
        CHECK(last_snapshot("FakeAvail")->time == at(10ms));

        // 1c) Stray trailing part without first==0, mismatched version on continuation part, and
        //     incomplete part at 50 ms aborted by a new part.first == 0 at the same step time 50 ms.
        const std::uint64_t unknown_before_restart = unknown();
        const auto partial50_v2 = encode_avail_parts(fake.session, at(50ms), 2, Availability::Unknown);
        const auto partial50_v3 = encode_avail_parts(fake.session, at(50ms), 3, Availability::Inactive);
        fake.step(partial50_v2.at(1)); // stray trailing part -> +1 unknown
        fake.step(partial50_v2.at(0)); // starts assembly for (50 ms, ver=2)
        fake.step(partial50_v3.at(1)); // version mismatch on continuation -> +1 unknown & aborts
        fake.step(partial50_v2.at(0)); // starts assembly for (50 ms, ver=2) again
        for (const auto& m : partial50_v3) // new part.first == 0 aborts incomplete (+1 unknown) and completes ver=3
        {
            fake.step(m);
        }
        CHECK(eventually([&] { return snapshot_count("FakeAvail") == 2; }, 30s));
        CHECK_EQ(unknown(), unknown_before_restart + 3);
        const auto s2 = last_snapshot("FakeAvail");
        CHECK(s2->time == at(50ms));
        CHECK_EQ(s2->version, std::uint64_t{3});
        CHECK(s2->states.front() == Availability::Inactive && s2->states.back() == Availability::Inactive);

        // 1d) final = true multi-part completion delivers snapshot before end() without incrementing unknown.
        const std::uint64_t unknown_before_final = unknown();
        for (const auto& m : encode_avail_parts(fake.session, at(60ms), 4, Availability::Unknown, /*final=*/true))
        {
            fake.step(m);
        }
        CHECK(eventually([&] { return fake.last_word_answers.load() >= 1; }, 30s));
        CHECK_EQ(snapshot_count("FakeAvail"), std::size_t{3});
        const auto s3 = last_snapshot("FakeAvail");
        CHECK(s3->time == at(60ms));
        CHECK_EQ(s3->version, std::uint64_t{4});
        CHECK(s3->states.front() == Availability::Unknown && s3->states.back() == Availability::Unknown);
        CHECK_EQ(unknown(), unknown_before_final);
    }

    // 2) end(link) discards incomplete partial availability at the same timestamp on final = true.
    {
        RawAgent fake("FakeEnd", registry.uri, 0x3102);
        fake.hello(kVariables, {}, 0, /*reporting=*/true);
        CHECK(eventually([&] { return side.hub.peers().size() == 2; }, 30s));
        CHECK(fake.wait_step_connected(*side.transport));
        const std::uint64_t unknown_before = unknown();
        const auto partial70 = encode_avail_parts(fake.session, at(70ms), 1, Availability::Active);
        fake.step(partial70.front());
        wire::Bytes final_msg, scratch;
        wire::encode_step(fake.session, at(70ms), true, {}, {}, nullptr, nullptr, wire::kMaxMessageBytes, scratch,
                          [&](const wire::Bytes& m) { final_msg = m; });
        fake.step(final_msg);
        CHECK(eventually([&] { return fake.last_word_answers.load() >= 1; }, 30s));
        CHECK_EQ(unknown(), unknown_before + 1);
        CHECK_EQ(snapshot_count("FakeEnd"), std::size_t{0});
    }

    // 3) on_hello link replacement discards incomplete partial availability on the replaced link.
    {
        RawAgent fake("FakeRepl", registry.uri, 0x3103);
        fake.hello(kVariables, {}, 0, /*reporting=*/true);
        CHECK(eventually([&] { return side.hub.peers().size() == 3; }, 30s));
        CHECK(fake.wait_step_connected(*side.transport));
        const std::uint64_t unknown_before = unknown();
        const auto partial80 = encode_avail_parts(fake.session, at(80ms), 1, Availability::Active);
        fake.step(partial80.front());
        // Same-timestamp value-only barrier ensures partial80 is sitting in assembling_states
        // without triggering step.time != partial_states_time discard.
        for (const auto& m : encode_values_parts(fake.session, at(80ms), 1))
        {
            fake.step(m);
        }
        CHECK(eventually(
            [&] {
                const auto latest = side.hub.latest("FakeRepl");
                return latest != nullptr && latest->time == at(80ms);
            },
            30s));
        CHECK_EQ(unknown(), unknown_before);

        // Replacement Hello for the same participant with a new session aborts the partial assembly.
        const std::uint64_t replacement_session = 0x3104;
        fake.hello(kVariables, "FakeRepl", replacement_session, /*reporting=*/true);
        CHECK(eventually(
            [&] {
                for (const auto& p : side.hub.peers())
                {
                    if (p.participant == "FakeRepl" && p.incarnation == "0000000000003104")
                    {
                        return true;
                    }
                }
                return false;
            },
            30s));
        CHECK_EQ(unknown(), unknown_before + 1);
        CHECK_EQ(snapshot_count("FakeRepl"), std::size_t{0});
    }

    side.hub.set_availability_tap({});
}

TEST_CASE(transport_applies_same_step_availability_before_values_across_single_and_split_messages)
{
    struct CommitRecord
    {
        std::string peer;
        bool is_values = false;
        SimTime time{};
        Availability seen_first_avail = Availability::Unknown;
    };
    std::mutex record_mutex;
    std::map<std::string, Availability> latest_avail;
    std::vector<CommitRecord> records;

    const InProcessRegistry registry;
    HubSide side(registry.uri, {"Small", "Boundary"});
    auto tracked_avail = [](const std::string& participant, const std::vector<Availability>& states) {
        if (participant == "RawSplit")
        {
            return states.empty() ? Availability::Unknown : states.front();
        }
        // Peer prepends built-in `ecu.connected` at index 0; application `v0` is at index 1.
        return states.size() > 1 ? states[1] : Availability::Unknown;
    };
    side.hub.set_availability_tap([&](const std::string& participant, const std::string&,
                                      const std::shared_ptr<const AvailabilitySnapshot>& snap) {
        const std::lock_guard lock(record_mutex);
        const Availability tracked = tracked_avail(participant, snap->states);
        latest_avail[participant] = tracked;
        records.push_back({participant, /*is_values=*/false, snap->time, tracked});
    });
    side.hub.set_values_tap([&](const std::string& participant, const std::string&,
                                const std::shared_ptr<const Snapshot>& sample) {
        const std::lock_guard lock(record_mutex);
        const auto it = latest_avail.find(participant);
        const Availability first = it != latest_avail.end() ? it->second : Availability::Unknown;
        records.push_back({participant, /*is_values=*/true, sample->time, first});
    });

    // 1) Real AgentTransport + HubTransport:
    //    - "Small" fits values + availability in one StepMessage.
    //    - "Boundary" has 220 double outputs at kMinMessageBytes (2048 B), where the 220 values
    //      alone occupy 2037 B so availability cannot share the values message.
    double small_v = 0.0;
    std::vector<double> boundary_v(220, 0.0);
    auto make_peer = [&](const char* name) {
        PeerOptions opts;
        opts.participant = name;
        opts.registry_uri = registry.uri;
        opts.lifecycle = LifecycleMode::Coordinated;
        opts.virtual_time = VirtualTimeOptions{10ms, std::nullopt, std::nullopt};
        opts.monitor = false;
        return std::make_unique<Peer>(opts);
    };
    auto small_peer = make_peer("Small");
    small_peer->set_agent_options(AgentOptions{.sample_period = 10ms});
    small_peer->output("v0", &small_v, VariableOptions{.availability = Availability::Unknown});
    small_peer->on_step([&](SimTime t) {
        small_v = static_cast<double>(to_ns(t) / 1'000'000);
        if (t == at(10ms))
        {
            small_peer->agent().set_availability("v0", Availability::Active);
        }
        else if (t == at(30ms))
        {
            small_peer->agent().set_availability("v0", Availability::Inactive);
        }
    });

    auto boundary_peer = make_peer("Boundary");
    boundary_peer->set_agent_options(AgentOptions{.sample_period = 10ms});
    for (std::size_t i = 0; i < boundary_v.size(); ++i)
    {
        VariableOptions vopts;
        if (i == 0)
        {
            vopts.availability = Availability::Unknown;
        }
        boundary_peer->output("v" + std::to_string(i), &boundary_v[i], vopts);
    }
    boundary_peer->on_step([&](SimTime t) {
        const double ms_val = static_cast<double>(to_ns(t) / 1'000'000);
        for (double& x : boundary_v)
        {
            x = ms_val;
        }
        if (t == at(10ms))
        {
            boundary_peer->agent().set_availability("v0", Availability::Active);
        }
        else if (t == at(30ms))
        {
            boundary_peer->agent().set_availability("v0", Availability::Inactive);
        }
    });

    auto small_tx = std::make_unique<AgentTransport>(small_peer->agent(), small_peer->runtime());
    auto boundary_tx = std::make_unique<AgentTransport>(
        boundary_peer->agent(), boundary_peer->runtime(),
        AgentTransportOptions{.max_message_bytes = wire::kMinMessageBytes});

    start_together(*side.controller, {small_peer.get(), boundary_peer.get()});
    CHECK(side.controller->wait_until_paused(scaled_timeout(20s)) == SimTime{});
    CHECK(side.hub.wait_settled({"Small", "Boundary"}, at(0ms), scaled_timeout(20s)));

    for (const auto& [target, expected_avail] : std::vector<std::pair<SimTime, Availability>>{
             {at(10ms), Availability::Active},
             {at(20ms), Availability::Active},
             {at(30ms), Availability::Inactive}})
    {
        side.controller->run_until(target);
        CHECK(side.controller->wait_until_paused(scaled_timeout(20s)) == target);
        CHECK(side.hub.wait_settled({"Small", "Boundary"}, target, scaled_timeout(20s)));
        const auto snap = side.hub.latest_of({"Small", "Boundary"});
        CHECK_EQ(snap.size(), std::size_t{2});
        for (const auto& pv : snap)
        {
            CHECK(pv.snapshot != nullptr && pv.snapshot->time == target);
            CHECK(pv.availability.size() > std::size_t{1});
            CHECK(pv.availability[0] == Availability::Active);
            CHECK(pv.availability[1] == expected_avail);
        }
    }

    // 2) Direct wire::encode_step() stream across all < 21 B remainder and multi-part boundaries
    //    (2048 B with 219, 220, 221, 222, 2500 doubles; 65536 B with 7274, 7275 doubles):
    //    intermediate messages commit availability without marking the peer settled, and the final
    //    message commits values only after the updated availability is already live.
    {
        RawAgent raw("RawSplit", registry.uri, 0x4201);
        std::string last_marker;
        side.hub.set_events_tap([&](const std::string& participant, const std::string&, std::span<const Event> events,
                                    std::uint64_t) {
            if (participant == "RawSplit" && !events.empty())
            {
                const std::lock_guard lock(record_mutex);
                last_marker = events.back().text;
            }
        });
        wire::Bytes scratch;
        std::uint64_t next_session = 0x4201;
        for (const auto& [max_bytes, var_count] : std::vector<std::pair<std::size_t, std::size_t>>{
                 {wire::kMinMessageBytes, 219},
                 {wire::kMinMessageBytes, 220},
                 {wire::kMinMessageBytes, 221},
                 {wire::kMinMessageBytes, 222},
                 {wire::kMinMessageBytes, 2500},
                 {wire::kMaxMessageBytes, 7274},
                 {wire::kMaxMessageBytes, 7275}})
        {
            const std::uint64_t cur_session = next_session++;
            {
                const std::lock_guard lock(record_mutex);
                latest_avail["RawSplit"] = Availability::Unknown;
            }
            raw.hello_reals(var_count, cur_session);
            CHECK(eventually(
                [&] {
                    const auto snap = side.hub.latest_of({"RawSplit"});
                    return !snap.empty() && snap[0].connected && snap[0].availability.size() == var_count &&
                           snap[0].availability.front() == Availability::Unknown && snap[0].snapshot == nullptr;
                },
                30s));
            if (cur_session == 0x4201)
            {
                CHECK(raw.wait_step_connected(*side.transport));
            }

            Snapshot sample{at(10ms), 1, std::vector<Value>(var_count, Value{42.5})};
            std::vector<Availability> states(var_count, Availability::Active);
            wire::AvailabilityView view{1, states};
            std::vector<wire::Bytes> msgs;
            wire::encode_step(cur_session, at(10ms), false, {}, {}, &sample, &view, max_bytes, scratch,
                              [&](const wire::Bytes& m) { msgs.push_back(m); });
            CHECK(msgs.size() >= std::size_t{2});

            // Deliver all messages except the final values message, followed by an event-only
            // marker on the same publisher so FIFO delivery guarantees every intermediate message
            // has already been handled by HubTransport without disturbing partial sample assembly.
            const std::size_t intermediate = msgs.size() - 1;
            for (std::size_t i = 0; i < intermediate; ++i)
            {
                raw.step(msgs[i]);
            }
            const std::string marker = "mid-" + std::to_string(cur_session);
            const std::vector<Event> marker_events{{at(10ms), EventLevel::Info, marker}};
            wire::Bytes marker_msg;
            wire::encode_step(cur_session, at(10ms), false, {}, marker_events, nullptr, nullptr,
                              wire::kMaxMessageBytes, scratch, [&](const wire::Bytes& m) { marker_msg = m; });
            raw.step(marker_msg);
            CHECK(eventually(
                [&] {
                    const std::lock_guard lock(record_mutex);
                    return last_marker == marker;
                },
                30s));

            // Intermediate messages have updated availability to Active, while the sample is not
            // yet complete so the peer must NOT be settled with stale or partial state.
            const auto mid = side.hub.latest_of({"RawSplit"});
            CHECK_EQ(mid.size(), std::size_t{1});
            CHECK(mid[0].snapshot == nullptr);
            CHECK(!peer_settled_at(mid[0], at(10ms)));
            CHECK(!side.hub.wait_settled({"RawSplit"}, at(10ms), 0ms));
            CHECK_EQ(mid[0].availability.size(), var_count);
            CHECK(mid[0].availability.front() == Availability::Active);
            CHECK(mid[0].availability.back() == Availability::Active);

            // Delivering the final message completes values and settles the peer with Active availability.
            raw.step(msgs.back());
            CHECK(side.hub.wait_settled({"RawSplit"}, at(10ms), scaled_timeout(20s)));
            const auto got = side.hub.latest_of({"RawSplit"});
            CHECK_EQ(got.size(), std::size_t{1});
            CHECK(peer_settled_at(got[0], at(10ms)));
            CHECK(got[0].snapshot != nullptr && got[0].snapshot->time == at(10ms));
            CHECK_EQ(got[0].availability.size(), var_count);
            CHECK(got[0].availability.front() == Availability::Active);
            CHECK(got[0].availability.back() == Availability::Active);
        }
    }

    side.controller->stop("done");
    small_peer->stop();
    boundary_peer->stop();
    small_tx.reset();
    boundary_tx.reset();
    side.hub.set_events_tap({});
    side.hub.set_values_tap({});
    side.hub.set_availability_tap({});

    // Verify that at every commit of values_tap, the step's updated availability was already live.
    const std::lock_guard lock(record_mutex);
    std::size_t raw_split_commits = 0;
    for (const char* peer : {"Small", "Boundary", "RawSplit"})
    {
        bool saw_30 = false;
        for (const auto& rec : records)
        {
            if (rec.peer != peer || !rec.is_values)
            {
                continue;
            }
            if (std::string(peer) == "RawSplit")
            {
                ++raw_split_commits;
            }
            if (rec.time == at(10ms) || rec.time == at(20ms))
            {
                CHECK(rec.seen_first_avail == Availability::Active);
            }
            else if (rec.time == at(30ms))
            {
                saw_30 = true;
                CHECK(rec.seen_first_avail == Availability::Inactive);
            }
        }
        if (std::string(peer) != "RawSplit")
        {
            CHECK(saw_30);
        }
    }
    CHECK_EQ(raw_split_commits, std::size_t{7});
}

TEST_CASE(link_info_records_session_incarnation_across_reconnect)
{
    InProcessRegistry registry;
    HubSide side(registry.uri, {"A"}, 10ms, /*start_paused=*/true);
    TestEcu a("A", registry.uri);

    std::optional<HelloReport> frozen_report;
    side.controller->set_start_window([&](const StartWindow& window) {
        frozen_report = side.transport->wait_for_hellos(
            {"A", "Ecu"}, std::min(window.deadline(), Wall::now() + scaled_timeout(30s)),
            [&window] { return window.cancelled(); });
    });

    auto ecu1 = std::make_unique<TestEcu>("Ecu", registry.uri, EcuOptions{.virtual_time = false});
    ecu1->peer->start(scaled_timeout(30s));
    start_together(*side.controller, {a.peer.get()});
    CHECK(frozen_report.has_value());

    const auto find_link = [](const std::vector<vehicle_sil::control_silkit::LinkInfo>& links, std::string_view name) {
        return std::find_if(links.begin(), links.end(),
                            [&](const vehicle_sil::control_silkit::LinkInfo& l) { return l.participant == name; });
    };
    const auto frozen_it = find_link(frozen_report->links, "Ecu");
    CHECK(frozen_it != frozen_report->links.end());
    CHECK(frozen_it->state == LinkState::Connected);
    CHECK(frozen_it->ready);
    CHECK(frozen_it->connection_id != 0);
    CHECK(!frozen_it->incarnation.empty());

    const auto live1 = side.transport->link("Ecu");
    CHECK(live1.has_value());
    CHECK_EQ(live1->connection_id, frozen_it->connection_id);
    CHECK(live1->incarnation == frozen_it->incarnation);

    const auto peers1 = side.hub.peers();
    const auto peer1 = std::find_if(peers1.begin(), peers1.end(),
                                    [](const PeerInfo& p) { return p.participant == "Ecu"; });
    CHECK(peer1 != peers1.end());
    CHECK_EQ(peer1->connection_id, frozen_it->connection_id);
    CHECK(peer1->incarnation == frozen_it->incarnation);

    // Replace Ecu with a new process/session while keeping the frozen HelloReport snapshot intact.
    const ConnectionId old_conn = frozen_it->connection_id;
    const std::string old_inc = frozen_it->incarnation;
    ecu1->end();
    ecu1.reset();
    CHECK(eventually(
        [&] {
            const auto l = side.transport->link("Ecu");
            return l && l->state == LinkState::Ended;
        },
        30s));

    auto ecu2 = std::make_unique<TestEcu>("Ecu", registry.uri, EcuOptions{.virtual_time = false});
    ecu2->peer->start(scaled_timeout(30s));
    CHECK(eventually(
        [&] {
            const auto l = side.transport->link("Ecu");
            return l && l->state == LinkState::Connected && l->ready && l->connection_id != 0 &&
                   l->connection_id != old_conn;
        },
        30s));

    const auto live2 = side.transport->link("Ecu");
    CHECK(live2.has_value());
    CHECK(!live2->incarnation.empty());
    CHECK(live2->incarnation != old_inc);

    const auto peers2 = side.hub.peers();
    const auto peer2 = std::find_if(peers2.begin(), peers2.end(),
                                    [](const PeerInfo& p) { return p.participant == "Ecu"; });
    CHECK(peer2 != peers2.end());
    CHECK_EQ(peer2->connection_id, live2->connection_id);
    CHECK(peer2->incarnation == live2->incarnation);

    // Frozen HelloReport::links still preserves the startup connection_id and incarnation even
    // after reconnect replaced the live link and Hub peer.
    CHECK_EQ(frozen_it->connection_id, old_conn);
    CHECK(frozen_it->incarnation == old_inc);

    ecu2->end();
    ecu2.reset();
    side.controller->stop("done");
    a.end();
}

TEST_CASE(only_an_early_probe_for_this_session_needs_a_ready_when_commands_open)
{
    using vehicle_sil::control_silkit::detail::CommandAdmission;
    constexpr std::uint64_t session = 42;
    const wire::Addressed probe{wire::Kind::Probe, session};

    CommandAdmission quiet;
    CHECK(!quiet.defer_probe({wire::Kind::Probe, session + 1}, session));
    CHECK(!quiet.defer_probe({wire::Kind::Command, session}, session));
    CHECK(!quiet.defer_probe({wire::Kind::LastWordReceived, session}, session));
    CHECK(!quiet.open());

    // The receive handler can run more than once while the constructor publishes Hello.
    CommandAdmission early;
    CHECK(early.defer_probe(probe, session));
    CHECK(early.defer_probe(probe, session));
    CHECK(!early.is_open());
    CHECK(early.open()); // One Ready now, even if the ECU never steps.
    CHECK(early.is_open());
    CHECK(!early.defer_probe(probe, session)); // Answer subsequent probes directly.
    early.close();
    CHECK(!early.defer_probe(probe, session));
    CHECK(early.is_closed());
}

TEST_CASE(hub_transport_probe_recovers_unready_no_step_link)
{
    const InProcessRegistry registry;
    HubSide side(registry.uri, {"A"}, 10ms, /*start_paused=*/true);
    TestEcu a("A", registry.uri);

    HelloReport start_hellos;
    side.controller->set_start_window([&](const StartWindow& window) {
        start_hellos = side.transport->wait_for_hellos(
            {"A"}, std::min(window.deadline(), Wall::now() + scaled_timeout(30s)),
            [&window] { return window.cancelled(); });
    });
    start_together(*side.controller, {a.peer.get()});
    CHECK(start_hellos.connected == std::vector<std::string>{"A"});
    CHECK(side.controller->wait_until_paused(scaled_timeout(20s)).has_value());

    // Absent and already-ready participants must return false from probe().
    CHECK(!side.transport->probe("AbsentPeer"));
    CHECK(!side.transport->probe("A"));

    // Create a raw SIL Kit participant that publishes Hello BEFORE subscribing to its command
    // topic (guaranteeing the initial on_hello() Probe is dropped) and never emits Step messages
    // (matching a paused or zero-ECU-paused late-joining peer).
    constexpr std::uint64_t kSession = 0x123456789abcdef0ULL;
    auto late = SilKit::CreateParticipant(
        SilKit::Config::ParticipantConfigurationFromString(vehicle_sil::default_participant_configuration(registry.uri)),
        "LatePaused", registry.uri);
    auto* hello_pub = late->CreateDataPublisher(topics::kHelloTopic, topics::spec(topics::kHelloTopic), 1);
    auto* submitted_pub = late->CreateDataPublisher(topics::kSubmittedTopic, topics::spec(topics::kSubmittedTopic), 0);

    wire::Hello hello;
    hello.participant = "LatePaused";
    hello.session = kSession;
    hello.virtual_time = false;
    wire::Bytes hello_bytes;
    std::string why;
    CHECK(wire::encode_hello(hello, hello_bytes, why));
    hello_pub->Publish(topics::span_of(hello_bytes));

    CHECK(eventually(
        [&] {
            const auto l = side.transport->link("LatePaused");
            return l && l->state == LinkState::Connected && !l->ready && l->connection_id != 0;
        },
        30s));

    // Subscribe to the command topic AFTER on_hello() already ran and dropped its initial Probe.
    auto probes_seen = std::make_shared<std::atomic<int>>(0);
    late->CreateDataSubscriber(
        topics::kCommandTopic, topics::command_spec(topics::command_group("LatePaused")),
        [probes_seen, submitted_pub, session = kSession](pubsub::IDataSubscriber*,
                                                         const pubsub::DataMessageEvent& event) {
            const std::span<const std::uint8_t> span(event.data.data(), event.data.size());
            const auto msg = wire::addressed(span);
            if (msg && msg->kind == wire::Kind::Probe && msg->session == session)
            {
                probes_seen->fetch_add(1, std::memory_order_release);
                wire::Bytes ready_bytes;
                wire::encode_session(wire::Kind::Ready, session, ready_bytes);
                submitted_pub->Publish(topics::span_of(ready_bytes));
            }
        });

    bool probe_sent = false;
    CHECK(eventually(
        [&] {
            if (side.transport->probe("LatePaused"))
            {
                probe_sent = true;
            }
            const auto l = side.transport->link("LatePaused");
            return l && l->state == LinkState::Connected && l->ready;
        },
        30s));

    CHECK(probe_sent);
    CHECK(probes_seen->load(std::memory_order_acquire) >= 1);
    CHECK(!side.transport->probe("LatePaused"));

    // Next valid operation: with_ready_link() now succeeds on the recovered link.
    bool saw_ready = false;
    CHECK(side.transport->with_ready_link("LatePaused", 0, [&](ConnectionId conn, std::string_view inc) {
        saw_ready = (conn != 0 && !inc.empty());
    }));
    CHECK(saw_ready);

    late.reset();
    side.controller->stop("done");
    a.end();
}
