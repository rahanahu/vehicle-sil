// SPDX-License-Identifier: MIT
//
// The traffic of a run's result without a process: which sample of a participant counts
// (run_traffic.hpp, fed with samples directly), what is read of a control agent's hello, who is on
// which network, what a network says of itself, and the run's samples (run_samples.hpp) between a
// hub, the scenario and the count. The same with real ECUs: launch_run.traffic
// (launch_run_launcher.cpp). How a network's traffic is worded in the outputs is in
// tests/launch/test_traffic.cpp.

#include "traffic_support.hpp"
#include "launch_test_util.hpp"

#include "vehicle_sil/runner/detail/run_samples.hpp"
#include "vehicle_sil/runner/detail/run_traffic.hpp"

#include "vehicle_sil/control/hub.hpp"
#include "vehicle_sil/scenario/scenario.hpp"
#include "vehicle_sil/scenario/scenario_run.hpp"
#include "vehicle_sil/scenario/timeline.hpp"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstddef>
#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <thread>
#include <utility>
#include <vector>

using namespace vehicle_sil;
using namespace vehicle_sil::runner;
using namespace vehicle_sil::config;
using namespace std::chrono_literals;
using vehicle_sil::config::test::check_text;
using vehicle_sil::runner::detail::RunSamples;
using vehicle_sil::runner::detail::TrafficColumns;
using vehicle_sil::runner::detail::TrafficLatest;
using vehicle_sil::runner::detail::TrafficSeen;
using vehicle_sil::runner::detail::TrafficPlan;
using vehicle_sil::runner::detail::TrafficSchema;
using namespace vehicle_sil::runner::test::traffic_support;

namespace {

/// Two described ECUs on the CAN network "BUS".
TrafficPlan pair_plan()
{
    TrafficPlan plan;
    plan.buses = {{"BUS", "can"}};
    plan.participants = {{"A", true, true, {"BUS"}}, {"B", true, true, {"BUS"}}};
    return plan;
}

/// What a participant of a result says, as one text.
std::string said(const TrafficParticipant& p)
{
    return p.name + " " + (p.counted() ? "counted" : traffic_not_counted_name(p.not_counted)) + " at " +
           (p.at ? std::to_string((*p.at - SimTime{}) / 1ms) : "-") + " sent " +
           (p.frames_sent ? std::to_string(*p.frames_sent) : "-") + " received " +
           (p.frames_received ? std::to_string(*p.frames_received) : "-");
}

std::string said(const RunTraffic& traffic)
{
    std::string out = "before " + std::to_string(traffic.before_ms) + "\n";
    for (const vehicle_sil::runner::TrafficUnplaced& p : traffic.unplaced)
    {
        out += "unplaced " + p.name + " " + vehicle_sil::runner::traffic_unplaced_reason_name(p.reason) + "\n";
    }
    for (const TrafficNetwork& network : traffic.per_network)
    {
        const std::optional<bool> delivered = network.delivered();
        out += network.name + " (" + network.kind + ")" +
               (!network.unplaced.empty() ? " unplaced " + std::to_string(network.unplaced.size()) : std::string{}) + " counted " +
               std::to_string(network.counted()) + " senders " +
               std::to_string(network.senders()) + " receivers " + std::to_string(network.receivers()) + " delivered " +
               (!delivered ? "?" : *delivered ? "yes" : "no") + "\n";
        for (const TrafficParticipant& p : network.participants)
        {
            out += "  " + said(p) + "\n";
        }
        for (const vehicle_sil::runner::TrafficUnplaced& p : network.unplaced)
        {
            out += "  " + p.name + " unplaced " + vehicle_sil::runner::traffic_unplaced_reason_name(p.reason) + "\n";
        }
    }
    return out;
}

constexpr SimDuration kStep = 10ms; // the controller's

/// The participants of a plan as the run's samples keep them: each sample is put with the
/// controller's time when it came.
struct Fed
{
    TrafficPlan plan;
    std::vector<TrafficLatest> latest;
    std::vector<TrafficSeen> seen;
    explicit Fed(TrafficPlan p) : plan(std::move(p)), latest(plan.participants.size()), seen(plan.participants.size()) {}
    void hello(std::size_t i, TrafficSchema schema)
    {
        seen[i].hello = true;
        seen[i].schema = std::move(schema);
    }
    void put(std::size_t i, std::shared_ptr<const control::Snapshot> s, std::chrono::milliseconds now)
    {
        latest[i].put(std::move(s), at(now), kStep);
    }
    RunTraffic finish(std::int64_t end_ms)
    {
        for (std::size_t i = 0; i < latest.size(); ++i)
        {
            seen[i].off_time = latest[i].off_time();
            seen[i].last = latest[i].last_before(at(std::chrono::milliseconds(end_ms)), kStep);
        }
        return vehicle_sil::runner::detail::count_traffic(plan, seen, end_ms);
    }
};

/// A runs every `step` from 0 and has sent one frame per step before; B has received them. The
/// samples up to `last` come. `lag`: how far the controller is behind when a sample comes (0: it
/// is in the step of 10 ms the ECU's step falls in; more: the samples come early, as while the
/// controller's step is held).
RunTraffic run_of(std::chrono::milliseconds step, std::chrono::milliseconds last, std::int64_t end_ms,
                  std::chrono::milliseconds lag = 0ms)
{
    Fed fed(pair_plan());
    fed.hello(0, counters("BUS"));
    fed.hello(1, counters("BUS"));
    for (std::chrono::milliseconds t = 0ms; t <= last; t += step)
    {
        const std::int64_t frames = t / step;
        // Never beyond the end: the run's end is the controller's last step.
        const std::chrono::milliseconds now = std::min(std::max(t / 10ms * 10ms - lag, 0ms), std::chrono::milliseconds(end_ms));
        fed.put(0, sample(t, 0, frames), now);
        fed.put(1, sample(t, frames, 0), now);
    }
    return fed.finish(end_ms);
}

} // namespace

TEST_CASE(the_numbers_are_those_of_the_last_step_before_the_end_whatever_came_after_it)
{
    // The run ends at 1000 ms. Of the steps from 1000 ms on, none, one or several samples came
    // before the run was over: the numbers are those of the step at 990 ms each time.
    const std::string expected = "before 1000\nBUS (can) counted 2 senders 1 receivers 1 delivered yes\n"
                                 "  A counted at 990 sent 99 received 0\n  B counted at 990 sent 0 received 99\n";
    for (const std::chrono::milliseconds last : {990ms, 1000ms, 1010ms, 1050ms})
    {
        check_text(said(run_of(10ms, last, 1000)), expected);
    }
}

TEST_CASE(when_the_samples_come_does_not_change_the_numbers)
{
    // The same samples, come while the controller was in the same step, a step behind, far behind.
    const std::string every = said(run_of(10ms, 1030ms, 1000));
    for (const std::chrono::milliseconds lag : {10ms, 20ms, 300ms})
    {
        check_text(said(run_of(10ms, 1030ms, 1000, lag)), every);
        check_text(said(run_of(5ms, 1030ms, 1000, lag)), said(run_of(5ms, 1030ms, 1000)));
    }
    CHECK(every.find("A counted at 990 sent 99") != std::string::npos);
}

TEST_CASE(an_ecu_with_finer_or_coarser_steps_than_the_controller_is_counted_by_its_own_steps)
{
    // 5 ms under a controller of 10 ms: its step at 995 ms began before the end, the one at 1000 ms did not.
    for (const std::chrono::milliseconds last : {995ms, 1000ms, 1005ms})
    {
        CHECK(said(run_of(5ms, last, 1000)).find("A counted at 995 sent 199 received 0") != std::string::npos);
    }
    // 100 ms: the step at 900 ms is the last before the end, also when the one at 1000 ms came.
    for (const std::chrono::milliseconds last : {900ms, 1000ms})
    {
        CHECK(said(run_of(100ms, last, 1000)).find("A counted at 900 sent 9 received 0") != std::string::npos);
    }
}

TEST_CASE(a_run_that_ends_while_it_stands_still_counts_the_steps_before_where_it_stood)
{
    // Paused at 500 ms: the sample of the step at 500 ms may have come; the controller's time
    // stays 500 ms, and the run ends there.
    for (const bool came : {false, true})
    {
        Fed fed(pair_plan());
        fed.hello(0, counters("BUS"));
        for (std::chrono::milliseconds t = 0ms; t < 500ms; t += 10ms)
        {
            fed.put(0, sample(t, 2, t / 10ms), t);
        }
        if (came)
        {
            fed.put(0, sample(500ms, 3, 50), 500ms);
        }
        check_text(said(fed.finish(500).per_network.at(0).participants.at(0)), "A counted at 490 sent 49 received 2");
    }
    // It went on instead: the step at 500 ms counts once the run ends beyond it.
    Fed fed(pair_plan());
    fed.hello(0, counters("BUS"));
    fed.put(0, sample(490ms, 2, 49), 490ms);
    fed.put(0, sample(500ms, 3, 50), 500ms);
    check_text(said(fed.finish(510).per_network.at(0).participants.at(0)), "A counted at 500 sent 50 received 3");
}

TEST_CASE(only_a_few_samples_are_kept_however_many_come)
{
    // An hour of steps of 5 ms: what is kept is the last sample of each step of the controller
    // from the one that runs on, and the last one before.
    TrafficLatest latest;
    std::shared_ptr<const control::Snapshot> first = sample(0ms, 0, 0);
    const std::weak_ptr<const control::Snapshot> gone = first;
    latest.put(std::move(first), at(0ms), kStep);
    std::vector<std::weak_ptr<const control::Snapshot>> all;
    for (std::chrono::milliseconds t = 5ms; t <= 3'600'000ms; t += 5ms)
    {
        std::shared_ptr<const control::Snapshot> s = sample(t, 0, t / 5ms);
        all.push_back(s);
        latest.put(std::move(s), at(t / 10ms * 10ms), kStep);
    }
    CHECK(gone.expired());
    const auto alive = std::count_if(all.begin(), all.end(), [](const auto& s) { return !s.expired(); });
    CHECK(alive <= 3);
    CHECK(!latest.off_time());
    CHECK(latest.last_before(at(3'600'000ms), kStep)->time == at(3'599'995ms));
    // A late sample (of a step before the controller's) still counts if it is the latest of its kind.
    latest.put(sample(3'599'996ms, 0, 7), at(3'600'000ms), kStep);
    CHECK(latest.last_before(at(3'600'000ms), kStep)->time == at(3'599'996ms));
    latest.put(sample(100ms, 0, 7), at(3'600'000ms), kStep);
    CHECK(latest.last_before(at(3'600'000ms), kStep)->time == at(3'599'996ms));
}

TEST_CASE(a_participant_far_ahead_of_the_controller_is_not_on_the_runs_time)
{
    // The simulation stands still at 100 ms; a participant in real time goes on.
    Fed fed(pair_plan());
    fed.hello(0, counters("BUS"));
    fed.hello(1, counters("BUS"));
    fed.put(1, sample(90ms, 1, 1), 100ms);
    for (std::size_t i = 0; i < TrafficLatest::kMaxAhead; ++i)
    {
        fed.put(0, sample(100ms + 10ms * static_cast<int>(i), 1, 1), 100ms);
    }
    CHECK(!fed.latest[0].off_time());
    fed.put(0, sample(100ms + 10ms * static_cast<int>(TrafficLatest::kMaxAhead), 1, 1), 100ms);
    CHECK(fed.latest[0].off_time());
    // Nothing of it is kept from then on, and the others are as they were.
    std::shared_ptr<const control::Snapshot> more = sample(5000ms, 1, 1);
    const std::weak_ptr<const control::Snapshot> kept = more;
    fed.put(0, std::move(more), 100ms);
    CHECK(kept.expired());
    check_text(said(fed.finish(100)), "before 100\nBUS (can) counted 1 senders 1 receivers 1 delivered ?\n"
                                      "  A real_time at - sent - received -\n  B counted at 90 sent 1 received 1\n");
    // One that runs in virtual time is a step or two ahead, never that far.
    Fed synced(pair_plan());
    synced.hello(0, counters("BUS"));
    for (std::chrono::milliseconds t = 0ms; t < 5000ms; t += 1ms)
    {
        synced.put(0, sample(t, 1, 1), std::max(t / 10ms * 10ms - 10ms, 0ms));
    }
    CHECK(!synced.latest[0].off_time());
}

TEST_CASE(a_participant_that_is_not_counted_says_why)
{
    TrafficPlan plan;
    plan.buses = {{"BUS", "can"}};
    for (const char* name : {"Silent", "Restarted", "RealTime", "Raw", "Mapped", "Early", "Odd", "Ok"})
    {
        plan.participants.push_back({name, true, true, {"BUS"}});
    }
    Fed fed(plan);
    // Silent: no hello.
    // Restarted: more than one process ran under its name.
    fed.hello(1, counters("BUS"));
    fed.put(1, sample(10ms, 1, 1), 10ms);
    fed.seen[1].restarted = true;
    // RealTime.
    fed.hello(2, counters("BUS", false));
    fed.put(2, sample(10ms, 1, 1), 10ms);
    // Raw: an agent, and no counters of this network.
    fed.hello(3, counters("OTHER"));
    fed.put(3, sample(10ms, 1, 1), 10ms);
    // Mapped.
    fed.hello(4, counters("BUS", true, true));
    fed.put(4, sample(10ms, 1, 1), 10ms);
    // Early: a hello, and only a sample of a step at the end.
    fed.hello(5, counters("BUS"));
    fed.put(5, sample(100ms, 1, 1), 100ms);
    // Odd: a sample without the two integers (not this agent's schema) is no sample.
    fed.hello(6, counters("BUS"));
    control::Snapshot shorter;
    shorter.time = at(10ms);
    shorter.values = {control::Value{true}};
    fed.put(6, std::make_shared<const control::Snapshot>(shorter), 10ms);
    // Ok.
    fed.hello(7, counters("BUS"));
    fed.put(7, sample(90ms, 4, 5), 90ms);
    const RunTraffic traffic = fed.finish(100);
    check_text(said(traffic), "before 100\nBUS (can) counted 1 senders 1 receivers 1 delivered ?\n"
                              "  Silent no_control_link at - sent - received -\n"
                              "  Restarted restarted at - sent - received -\n"
                              "  RealTime real_time at - sent - received -\n"
                              "  Raw no_counters at - sent - received -\n"
                              "  Mapped mapped at - sent - received -\n"
                              "  Early no_sample at - sent - received -\n"
                              "  Odd no_sample at - sent - received -\n"
                              "  Ok counted at 90 sent 5 received 4\n");
    const auto& rows = traffic.per_network.at(0).participants;
    CHECK(!rows.at(0).virtual_time.has_value());
    CHECK(rows.at(2).virtual_time == std::optional<bool>(false));
    CHECK(rows.at(7).virtual_time == std::optional<bool>(true));
}

TEST_CASE(a_network_says_whether_what_was_sent_arrived_as_far_as_the_counters_tell)
{
    const auto counted = [](const char* name, std::int64_t sent, std::int64_t received) {
        return TrafficParticipant{name, TrafficNotCounted::None, true, at(90ms), sent, received};
    };
    const TrafficParticipant other{"Tool", TrafficNotCounted::NoCounters, true};
    const auto of = [](std::vector<TrafficParticipant> participants, std::size_t unplaced = 0) {
        const TrafficNetwork network{"BUS", "can", std::move(participants),
                                     std::vector<vehicle_sil::runner::TrafficUnplaced>(unplaced, vehicle_sil::runner::TrafficUnplaced{"Bridge"})};
        const std::optional<bool> delivered = network.delivered();
        return std::to_string(network.counted()) + " " + std::to_string(network.senders()) + " " +
               std::to_string(network.receivers()) + " " + (!delivered ? "?" : *delivered ? "yes" : "no");
    };
    // One sends, one only listens: as it should be.
    check_text(of({counted("Engine", 11, 0), counted("Dashboard", 0, 11)}), "2 1 1 yes");
    check_text(of({counted("A", 5, 5), counted("B", 5, 5)}), "2 2 2 yes");
    check_text(of({counted("A", 5, 5), counted("B", 5, 0)}), "2 2 1 yes");
    // Sent, and nobody else received.
    check_text(of({counted("Engine", 11, 0)}), "1 1 0 no");
    check_text(of({counted("Engine", 11, 0), counted("Dashboard", 0, 0)}), "2 1 0 no");
    // Cannot be said: nobody sent, nobody is counted, nobody is known, or one that is not counted may have received.
    check_text(of({counted("A", 0, 0), counted("B", 0, 4)}), "2 0 1 ?");
    check_text(of({other}), "0 0 0 ?");
    check_text(of({}), "0 0 0 ?");
    check_text(of({counted("Engine", 11, 0), other}), "1 1 0 ?");
    check_text(of({counted("Engine", 11, 3), other}), "1 1 1 ?");
    // A participant's own frames are not in what it received: the one sender that is the one
    // receiver heard someone the launcher does not count, who may have heard it.
    check_text(of({counted("Engine", 11, 3), counted("Dashboard", 0, 0)}), "2 1 1 ?");
    check_text(of({counted("Engine", 11, 3)}), "1 1 1 ?");
    // A participant of the run that may be on this network without the launcher knowing (a bridge).
    check_text(of({counted("Engine", 11, 0)}, 1), "1 1 0 ?");
    check_text(of({counted("Engine", 11, 0), counted("Dashboard", 0, 0)}, 2), "2 1 0 ?");
    // One that is not counted, or unplaced, does not take away what the counted ones show.
    check_text(of({counted("Engine", 11, 0), counted("Dashboard", 0, 11), other}), "2 1 1 yes");
    check_text(of({counted("Engine", 11, 0), counted("Dashboard", 0, 11)}, 1), "2 1 1 yes");
}

TEST_CASE(every_network_of_the_file_is_there_with_who_is_known_to_be_on_it)
{
    TrafficPlan plan;
    plan.buses = {{"FIRST", "can"}, {"UNUSED", "lin"}, {"SECOND", "can"}};
    plan.participants = {{"Described", true, true, {"SECOND", "FIRST", "NOT_IN_THE_FILE"}},
                         {"Tool", true, false, {}},
                         {"Disabled", false, true, {"FIRST"}},
                         {"Quiet", true, false, {}}};
    Fed fed(plan);
    fed.hello(0, TrafficSchema{true, {TrafficColumns{"FIRST", 1, 0, false}}});
    fed.put(0, sample(0ms, 1, 2), 0ms);
    // Without --describe: where its agent has counters (also of a network that is not in the file).
    fed.hello(1, TrafficSchema{true, {TrafficColumns{"SECOND", 1, 0, false}, TrafficColumns{"ELSEWHERE", 1, 0, false}}});
    fed.put(1, sample(0ms, 3, 4), 0ms);
    // Quiet (without --describe and without a control agent) may be on any of them, and Tool on
    // those its agent has no counters for.
    check_text(said(fed.finish(10)), "before 10\nunplaced Quiet no_control_link\n"
                                     "FIRST (can) unplaced 2 counted 1 senders 1 receivers 1 delivered ?\n"
                                     "  Described counted at 0 sent 2 received 1\n"
                                     "  Tool unplaced no_counters\n"
                                     "  Quiet unplaced no_control_link\n"
                                     "UNUSED (lin) unplaced 2 counted 0 senders 0 receivers 0 delivered ?\n"
                                     "  Tool unplaced no_counters\n"
                                     "  Quiet unplaced no_control_link\n"
                                     "SECOND (can) unplaced 1 counted 1 senders 1 receivers 1 delivered ?\n"
                                     "  Described no_counters at - sent - received -\n"
                                     "  Tool counted at 0 sent 4 received 3\n"
                                     "  Quiet unplaced no_control_link\n");
    // Nobody is known to be on a network of the file (participants without --describe and
    // without a control agent): it is there all the same. No network in the file: none.
    Fed unknown(TrafficPlan{{{"BUS", "can"}}, {{"Tool", true, false, {}}}});
    check_text(said(unknown.finish(10)), "before 10\nunplaced Tool no_control_link\n"
                                         "BUS (can) unplaced 1 counted 0 senders 0 receivers 0 delivered ?\n"
                                         "  Tool unplaced no_control_link\n");
    Fed none(TrafficPlan{{}, {{"Tool", true, false, {}}}});
    CHECK(none.finish(10).per_network.empty());
}

TEST_CASE(a_participant_known_on_no_network_keeps_a_network_from_saying_nothing_arrived)
{
    // A counted sender that nobody counted heard, and a bridge without --describe and without a
    // control agent: the frames may have reached the bridge.
    TrafficPlan plan;
    plan.buses = {{"BUS", "can"}};
    plan.participants = {{"Engine", true, true, {"BUS"}}, {"Bridge", true, false, {}}};
    Fed bridged(plan);
    bridged.hello(0, counters("BUS"));
    bridged.put(0, sample(0ms, 0, 11), 0ms);
    check_text(said(bridged.finish(10)), "before 10\nunplaced Bridge no_control_link\n"
                                         "BUS (can) unplaced 1 counted 1 senders 1 receivers 0 delivered ?\n"
                                         "  Engine counted at 0 sent 11 received 0\n"
                                         "  Bridge unplaced no_control_link\n");
    // Without the bridge in the run (disabled), nothing arrived.
    plan.participants.at(1).in_run = false;
    Fed alone(plan);
    alone.hello(0, counters("BUS"));
    alone.put(0, sample(0ms, 0, 11), 0ms);
    check_text(said(alone.finish(10)), "before 10\nBUS (can) counted 1 senders 1 receivers 0 delivered no\n"
                                       "  Engine counted at 0 sent 11 received 0\n");
    // A control agent with counters only of a network that is not in the file places it nowhere,
    // and the reason says that this is so in every run (not: its hello did not come this time);
    // with counters of a network of the file, it is placed there and counted.
    plan.participants.at(1).in_run = true;
    Fed elsewhere(plan);
    elsewhere.hello(0, counters("BUS"));
    elsewhere.put(0, sample(0ms, 0, 11), 0ms);
    elsewhere.hello(1, counters("ELSEWHERE"));
    check_text(said(elsewhere.finish(10)), "before 10\nunplaced Bridge no_counters\n"
                                           "BUS (can) unplaced 1 counted 1 senders 1 receivers 0 delivered ?\n"
                                           "  Engine counted at 0 sent 11 received 0\n"
                                           "  Bridge unplaced no_counters\n");
    Fed placed(plan);
    placed.hello(0, counters("BUS"));
    placed.put(0, sample(0ms, 0, 11), 0ms);
    placed.hello(1, counters("BUS"));
    placed.put(1, sample(0ms, 0, 0), 0ms);
    check_text(said(placed.finish(10)), "before 10\nBUS (can) counted 2 senders 1 receivers 0 delivered no\n"
                                        "  Engine counted at 0 sent 11 received 0\n"
                                        "  Bridge counted at 0 sent 0 received 0\n");
}

TEST_CASE(a_participant_placed_on_one_network_by_its_counters_may_be_on_another_one_too)
{
    // A gateway without --describe: J1939 counters for CAN_A, raw CAN (no counters) on CAN_B.
    // The engine's frames on CAN_B may have reached it.
    TrafficPlan plan;
    plan.buses = {{"CAN_A", "can"}, {"CAN_B", "can"}};
    plan.participants = {{"Gateway", true, false, {}}, {"Engine", true, true, {"CAN_B"}}};
    Fed fed(plan);
    fed.hello(0, counters("CAN_A"));
    fed.put(0, sample(0ms, 0, 0), 0ms);
    fed.hello(1, counters("CAN_B"));
    fed.put(1, sample(0ms, 0, 11), 0ms);
    check_text(said(fed.finish(10)), "before 10\n"
                                     "CAN_A (can) counted 1 senders 0 receivers 0 delivered ?\n"
                                     "  Gateway counted at 0 sent 0 received 0\n"
                                     "CAN_B (can) unplaced 1 counted 1 senders 1 receivers 0 delivered ?\n"
                                     "  Engine counted at 0 sent 11 received 0\n"
                                     "  Gateway unplaced no_counters\n");
    // A described participant is where --describe says, and nowhere else: with the gateway
    // described (on CAN_A only), nothing arrived on CAN_B.
    plan.participants.at(0) = {"Gateway", true, true, {"CAN_A"}};
    Fed described(plan);
    described.hello(0, counters("CAN_A"));
    described.put(0, sample(0ms, 0, 0), 0ms);
    described.hello(1, counters("CAN_B"));
    described.put(1, sample(0ms, 0, 11), 0ms);
    check_text(said(described.finish(10)), "before 10\n"
                                           "CAN_A (can) counted 1 senders 0 receivers 0 delivered ?\n"
                                           "  Gateway counted at 0 sent 0 received 0\n"
                                           "CAN_B (can) counted 1 senders 1 receivers 0 delivered no\n"
                                           "  Engine counted at 0 sent 11 received 0\n");
    // Its hello did not come: it is known on no network, and the reason is another one.
    plan.participants.at(0) = {"Gateway", true, false, {}};
    Fed late(plan);
    late.hello(1, counters("CAN_B"));
    late.put(1, sample(0ms, 0, 11), 0ms);
    check_text(said(late.finish(10)), "before 10\nunplaced Gateway no_control_link\n"
                                      "CAN_A (can) unplaced 1 counted 0 senders 0 receivers 0 delivered ?\n"
                                      "  Gateway unplaced no_control_link\n"
                                      "CAN_B (can) unplaced 1 counted 1 senders 1 receivers 0 delivered ?\n"
                                      "  Engine counted at 0 sent 11 received 0\n"
                                      "  Gateway unplaced no_control_link\n");
}

TEST_CASE(the_counters_of_a_hello_are_found_by_the_names_the_agent_announced)
{
    const auto variable = [](std::string name, control::ValueType type = control::ValueType::Integer) {
        control::VariableInfo v;
        v.name = std::move(name);
        v.type = type;
        v.causality = control::Causality::Output;
        return v;
    };
    control::PeerInfo peer;
    peer.participant = "Engine";
    peer.virtual_time = false;
    peer.schema = {variable("engine.speed", control::ValueType::Real), variable("j1939.BUS.frames_received"),
                   variable("j1939.BUS.frames_sent"),                  variable("j1939.A.B.frames_sent"),
                   variable("j1939.A.B.frames_received"),              variable("j1939.BUS.send_failures"),
                   variable("j1939..frames_sent"),                     variable("j1939.REAL.frames_sent", control::ValueType::Real),
                   variable("j1939.HALF.frames_sent")};
    TrafficSchema schema = vehicle_sil::runner::detail::traffic_schema(peer);
    CHECK(!schema.virtual_time);
    CHECK_EQ(schema.counters.size(), std::size_t{3});
    CHECK(schema.counters.at(0).network == "BUS" && schema.counters.at(0).received == std::optional<std::size_t>(1) &&
          schema.counters.at(0).sent == std::optional<std::size_t>(2) && !schema.counters.at(0).mapped &&
          schema.counters.at(0).complete());
    // A name of a network may have dots.
    CHECK(schema.counters.at(1).network == "A.B" && schema.counters.at(1).sent == std::optional<std::size_t>(3) &&
          schema.counters.at(1).received == std::optional<std::size_t>(4));
    CHECK(schema.counters.at(2).network == "HALF" && !schema.counters.at(2).complete());

    // With a variable map: the clients see other names; the agent's are beside them, and a
    // counter that a mapping applies to is marked.
    peer.schema.at(1).name = "received_here";
    peer.schema.at(0).name = "j1939.FAKE.frames_sent"; // a name a mapping made up: not a counter
    peer.schema.at(0).type = control::ValueType::Integer;
    peer.sources.assign(peer.schema.size(), std::string{});
    peer.sources.at(0) = "engine.speed";
    peer.sources.at(1) = "j1939.BUS.frames_received";
    schema = vehicle_sil::runner::detail::traffic_schema(peer);
    CHECK_EQ(schema.counters.size(), std::size_t{3});
    CHECK(schema.counters.at(0).network == "BUS" && schema.counters.at(0).mapped && schema.counters.at(0).complete());
    CHECK(!schema.counters.at(1).mapped);
}

TEST_CASE(a_described_participants_networks_are_under_the_simulations_names)
{
    SimulationConfig config;
    config.networks = {NetworkConfig{"VehicleCAN", NetworkKind::Can, 3, true}, NetworkConfig{"Broken", NetworkKind::Can, 4, false},
                       NetworkConfig{"BodyLIN", NetworkKind::Lin, 5, true}};
    ParticipantConfig engine;
    engine.name = "Engine";
    engine.network_names = {NetworkName{"VehicleCAN", "J1939_CAN", 8}};
    ParticipantConfig tool;
    tool.name = "Tool";
    tool.describe = false;
    ParticipantConfig off;
    off.name = "Off";
    off.enabled = false;
    config.participants = {engine, tool, off};
    CheckReport check;
    check.participants.resize(3);
    ReportedEcu ecu;
    ecu.description.networks = {NetworkDescription{"J1939_CAN"}, NetworkDescription{"BodyLIN", NetworkUse::LinMaster}};
    check.participants[0].ecu = ecu;
    check.participants[2].ecu = ecu;
    std::vector<vehicle_sil::runner::RunMember> members(3); // participants of the file: none is a bridge of --connect
    const TrafficPlan plan = vehicle_sil::runner::detail::traffic_plan(config, check, members);
    CHECK_EQ(plan.buses.size(), std::size_t{2});
    CHECK(plan.buses.at(0).name == "VehicleCAN" && plan.buses.at(0).kind == "can" && plan.buses.at(1).name == "BodyLIN" &&
          plan.buses.at(1).kind == "lin");
    CHECK_EQ(plan.participants.size(), std::size_t{3});
    CHECK(plan.participants.at(0).name == "Engine" && plan.participants.at(0).in_run && plan.participants.at(0).described &&
          plan.participants.at(0).on == (std::vector<std::string>{"VehicleCAN", "BodyLIN"}));
    CHECK(plan.participants.at(1).in_run && !plan.participants.at(1).described && plan.participants.at(1).on.empty());
    CHECK(!plan.participants.at(2).in_run);
    // A bridge of --connect (the plan's mark) carries the frames of the others: known, on no network of its own.
    members[1].outside = vehicle_sil::config::NetworkOutside{"VehicleCAN", "vehicle_sil_can_bridge", "/t/can", "can0", "bridge.VehicleCAN", std::nullopt};
    const TrafficPlan connected = vehicle_sil::runner::detail::traffic_plan(config, check, members);
    CHECK(connected.participants.at(1).described && connected.participants.at(1).on.empty());
    CHECK(connected.participants.at(0).described && !connected.participants.at(0).on.empty());
}

namespace {

/// A control agent at a hub, as the hub's transport would bring it: variables
/// [j1939.BUS.frames_received, j1939.BUS.frames_sent].
struct FakeAgent
{
    struct Link final : control::AgentLink
    {
        bool send(const control::Command&) override { return true; }
    };
    control::Hub& hub;
    std::string name;
    control::ConnectionId connection = 0;
    std::uint64_t sequence = 0;

    FakeAgent(control::Hub& h, std::string participant, const std::string& incarnation, bool virtual_time = true) :
      hub(h), name(std::move(participant))
    {
        control::PeerHello hello;
        hello.participant = name;
        hello.incarnation = incarnation;
        hello.virtual_time = virtual_time;
        for (const char* field : {"j1939.BUS.frames_received", "j1939.BUS.frames_sent"})
        {
            control::VariableInfo v;
            v.name = field;
            v.type = control::ValueType::Integer;
            v.causality = control::Causality::Output;
            hello.schema.push_back(std::move(v));
        }
        connection = hub.agent_connected(std::move(hello), std::make_shared<Link>());
    }
    void step(std::chrono::milliseconds time, std::int64_t received, std::int64_t sent)
    {
        control::Snapshot s;
        s.time = at(time);
        s.sequence = ++sequence;
        s.values = {control::Value{received}, control::Value{sent}};
        hub.agent_values(connection, std::move(s));
    }
};

/// The samples of a run with A and B on BUS, at a hub, with a controller whose time the test sets.
struct Tapped
{
    control::Hub hub;
    SimTime now{};
    RunSamples samples{{"A", "B"}, pair_plan()};
    Tapped()
    {
        samples.tap(hub, kStep, [this] { return now; });
    }
    /// What the scenario takes, as "place/time".
    std::vector<std::string> taken()
    {
        std::vector<std::string> out;
        for (const auto& [participant, s] : samples.take())
        {
            out.push_back(std::to_string(participant) + "@" + std::to_string((s->time - SimTime{}) / 1ms));
        }
        return out;
    }
};

} // namespace

TEST_CASE(the_samples_of_a_hub_are_counted_and_from_its_beginning_go_to_the_scenario)
{
    Tapped t;
    FakeAgent a(t.hub, "A", "a1");
    FakeAgent b(t.hub, "B", "b1");
    FakeAgent stranger(t.hub, "Stranger", "s1");
    // Before the scenario begins (a participant that does not wait for the start): counted only.
    a.step(0ms, 0, 0);
    stranger.step(0ms, 9, 9);
    CHECK(t.taken().empty());
    t.samples.scenario_begins({"a1", "b1"});
    t.now = at(10ms);
    a.step(10ms, 0, 1);
    b.step(10ms, 1, 0);
    stranger.step(10ms, 9, 9);
    CHECK(t.taken() == (std::vector<std::string>{"0@10", "1@10"}));
    t.now = at(20ms);
    a.step(20ms, 0, 2);
    b.step(20ms, 2, 0);
    t.now = at(30ms);
    a.step(30ms, 0, 3);
    CHECK(t.taken() == (std::vector<std::string>{"0@20", "1@20", "0@30"}));
    CHECK(t.taken().empty());
    // The scenario is over: nothing is kept for it any more.
    b.step(30ms, 3, 0);
    t.samples.scenario_ends();
    t.now = at(40ms);
    a.step(40ms, 0, 4);
    CHECK(t.taken().empty());
    check_text(said(t.samples.finish(40)), "before 40\nBUS (can) counted 2 senders 1 receivers 1 delivered yes\n"
                                           "  A counted at 30 sent 3 received 0\n  B counted at 30 sent 0 received 3\n");
    // The tap is gone.
    a.step(50ms, 0, 5);
    t.samples.untap();
}

TEST_CASE(the_scenario_gets_only_the_samples_of_the_agents_that_were_there_when_it_began)
{
    Tapped t;
    FakeAgent a(t.hub, "A", "a1");
    FakeAgent b(t.hub, "B", "b1");
    t.samples.scenario_begins({"a1", ""}); // the scenario does not use B
    a.step(10ms, 0, 1);
    b.step(10ms, 1, 0);
    FakeAgent again(t.hub, "A", "a2"); // started again: not the agent the scenario began with
    again.step(20ms, 0, 1);
    CHECK(t.taken() == (std::vector<std::string>{"0@10"}));
}

TEST_CASE(a_flood_while_nobody_looks_loses_nothing_of_the_scenario_and_of_the_count)
{
    // The simulation stands still at 100 ms for a long time (nobody takes samples: the scenario
    // holds no step, a run without one never takes). B runs in real time and goes on sending; then
    // the simulation goes on and A's samples come. Every sample of A reaches the scenario, and A
    // is counted by its last step.
    Tapped t;
    FakeAgent a(t.hub, "A", "a1");
    FakeAgent b(t.hub, "B", "b1", false);
    t.samples.scenario_begins({"a1", ""});
    t.now = at(90ms);
    a.step(90ms, 0, 9);
    t.now = at(100ms);
    for (int i = 0; i < 200'000; ++i)
    {
        b.step(100ms + std::chrono::milliseconds(i), 0, 0);
    }
    a.step(100ms, 0, 10);
    a.step(105ms, 0, 11);
    t.now = at(110ms);
    a.step(110ms, 0, 12);
    CHECK(t.taken() == (std::vector<std::string>{"0@90", "0@100", "0@105", "0@110"}));
    check_text(said(t.samples.finish(110)), "before 110\nBUS (can) counted 1 senders 1 receivers 0 delivered ?\n"
                                            "  A counted at 105 sent 11 received 0\n  B real_time at - sent - received -\n");
}

TEST_CASE(a_participant_whose_samples_did_not_come_is_told_from_one_without_an_agent)
{
    Tapped t;
    FakeAgent a(t.hub, "A", "a1");
    check_text(said(t.samples.finish(100)), "before 100\nBUS (can) counted 0 senders 0 receivers 0 delivered ?\n"
                                            "  A no_sample at - sent - received -\n  B no_control_link at - sent - received -\n");
}

TEST_CASE(a_participant_that_was_started_again_is_not_counted)
{
    // Seen by its samples.
    {
        Tapped t;
        FakeAgent first(t.hub, "A", "a1");
        first.step(0ms, 0, 5);
        FakeAgent second(t.hub, "A", "a2");
        t.now = at(20ms);
        second.step(20ms, 0, 1);
        CHECK(said(t.samples.finish(100)).find("A restarted at") != std::string::npos);
    }
    // Seen by the hub's hello only: the samples are the first process's, the hello is the second's.
    {
        Tapped t;
        FakeAgent first(t.hub, "A", "a1");
        first.step(0ms, 0, 5);
        FakeAgent second(t.hub, "A", "a2");
        CHECK(said(t.samples.finish(100)).find("A restarted at") != std::string::npos);
    }
}

TEST_CASE(run_samples_dynamic_history_seeds_handles_incarnation_change_and_isolates_recorder)
{
    // Build a tapped RunSamples with keep_history = true.
    control::Hub hub;
    TrafficPlan plan;
    RunSamples samples({"A", "B"}, plan, /*keep_history=*/true);
    SimTime now{};
    samples.tap(hub, 10ms, [&now] { return now; });

    FakeAgent a(hub, "A", "a1");
    FakeAgent b(hub, "B", "b1");
    // Start manual timeline recording on A and B.
    samples.recording_begins({"a1", "b1"});

    now = at(10ms);
    a.step(10ms, 1, 0);
    b.step(10ms, 0, 1);
    now = at(20ms);
    a.step(20ms, 2, 0);
    // Guard P = 20ms: A already delivered @20ms (prev=@10ms, curr=@20ms); B only delivered @10ms (curr=@10ms).
    const auto seeds = samples.dynamic_scenario_begins({"a1", "b1"}, at(20ms));
    CHECK(seeds.size() == 2);
    CHECK(seeds[0] && seeds[0]->time == at(10ms)); // prev (< 20ms)
    CHECK(seeds[1] && seeds[1]->time == at(10ms)); // curr (< 20ms)
    // A's @20ms sample was queued for scenario_queue_.
    const auto taken = samples.take();
    CHECK(taken.size() == 1 && taken[0].first == 0 && taken[0].second->time == at(20ms));

    // scenario_ends() must NOT clear recorder_queue_.
    samples.scenario_ends();
    const auto recorded = samples.take_recorded();
    CHECK(recorded.size() == 3);

    // Incarnation change clears prev/curr so stale snapshots from old process are never seeded.
    FakeAgent a_new(hub, "A", "a2");
    a_new.step(30ms, 0, 0);
    const auto stale_seeds = samples.dynamic_scenario_begins({"a1", ""}, at(40ms));
    CHECK(!stale_seeds[0]);
    const auto fresh_seeds = samples.dynamic_scenario_begins({"a2", ""}, at(40ms));
    CHECK(fresh_seeds[0] && fresh_seeds[0]->time == at(30ms));

    static_cast<void>(samples.finish(50));
}

TEST_CASE(run_samples_stamps_disconnects_with_virtual_time_and_clears_stale_history)
{
    control::Hub hub;
    TrafficPlan plan;
    RunSamples samples({"A", "B"}, plan, /*keep_history=*/true);
    SimTime now = at(10ms);
    samples.tap(hub, 10ms, [&now] { return now; });

    FakeAgent a(hub, "A", "a1");
    FakeAgent b(hub, "B", "b1");
    FakeAgent outsider(hub, "C", "c1");

    a.step(10ms, 1, 0);
    b.step(10ms, 0, 1);

    // Scenario watches A ("a1") and B ("b1").
    samples.scenario_begins({"a1", "b1"});

    // Disconnects are stamped with controller virtual time `now_()`, not wall-clock time.
    now = at(30ms);
    hub.agent_disconnected(outsider.connection); // unknown to RunSamples: ignored
    hub.agent_disconnected(a.connection);
    now = at(40ms);
    hub.agent_ended(b.connection, "left");

    const auto events = samples.take_disconnects();
    CHECK_EQ(events.size(), std::size_t{2});
    CHECK(events[0].participant == 0 && events[0].at == at(30ms));
    CHECK(events[1].participant == 1 && events[1].at == at(40ms));
    CHECK(samples.take_disconnects().empty());

    // A restart of A under a different incarnation ("a2") disconnecting does not emit a disconnect
    // for the scenario bound to "a1".
    FakeAgent a2(hub, "A", "a2");
    now = at(50ms);
    hub.agent_disconnected(a2.connection);
    CHECK(samples.take_disconnects().empty());

    // Direct incarnation replacement of a connected scenario peer (as HubTransport::on_hello does
    // before agent_disconnected(old)) emits a virtual-time disconnect event for the dead incarnation.
    FakeAgent a_live(hub, "A", "a_live");
    now = at(52ms);
    a_live.step(52ms, 3, 0);
    samples.scenario_begins({"a_live", ""});
    now = at(55ms);
    FakeAgent a_restarted(hub, "A", "a_restarted"); // replaces connected "a_live" without prior disconnect
    hub.agent_disconnected(a_live.connection);      // old link reports disconnect after replacement
    {
        const auto replaced_events = samples.take_disconnects();
        CHECK_EQ(replaced_events.size(), std::size_t{1});
        CHECK(replaced_events[0].participant == 0 && replaced_events[0].at == at(55ms));
    }
    hub.agent_disconnected(a_restarted.connection);
    CHECK(samples.take_disconnects().empty());

    // Disconnecting clears keep_history_ seeds so dynamic_scenario_begins() never seeds stale values.
    FakeAgent a3(hub, "A", "a3");
    now = at(60ms);
    a3.step(60ms, 5, 0);
    now = at(70ms);
    hub.agent_disconnected(a3.connection);
    const auto seeds_after_disc = samples.dynamic_scenario_begins({"a3", ""}, at(80ms));
    CHECK_EQ(seeds_after_disc.size(), std::size_t{2});
    CHECK(!seeds_after_disc[0]);

    // scenario_ends() clears unread disconnect events, and untap() removes the hub disconnect tap.
    FakeAgent b2(hub, "B", "b2");
    samples.scenario_begins({"", "b2"});
    now = at(90ms);
    hub.agent_disconnected(b2.connection);
    samples.scenario_ends();
    CHECK(samples.take_disconnects().empty());

    samples.untap();
    FakeAgent b3(hub, "B", "b3");
    samples.scenario_begins({"", "b3"});
    hub.agent_disconnected(b3.connection);
    CHECK(samples.take_disconnects().empty());
}

TEST_CASE(traffic_counts_raw_can_lin_and_ethernet_counters)
{
    using vehicle_sil::runner::detail::traffic_schema;
    auto make_schema = [](std::initializer_list<std::string_view> names) {
        control::PeerInfo peer;
        peer.virtual_time = true;
        for (std::string_view n : names)
        {
            control::VariableInfo v;
            v.name = std::string(n);
            v.type = control::ValueType::Integer;
            v.causality = control::Causality::Output;
            peer.schema.push_back(std::move(v));
        }
        return traffic_schema(peer);
    };

    TrafficPlan plan;
    plan.buses = {{"RAW_BUS", "can"}, {"BODY_LIN", "lin"}, {"ETH_BUS", "ethernet"}};
    plan.participants = {
        {"CanA", true, true, {"RAW_BUS"}},
        {"CanB", true, true, {"RAW_BUS"}},
        {"LinM", true, true, {"BODY_LIN"}},
        {"LinS", true, true, {"BODY_LIN"}},
        {"EthA", true, true, {"ETH_BUS"}},
        {"EthB", true, true, {"ETH_BUS"}},
    };
    Fed fed(plan);
    fed.hello(0, make_schema({"can.RAW_BUS.frames_received", "can.RAW_BUS.frames_sent"}));
    fed.hello(1, make_schema({"can.RAW_BUS.frames_received", "can.RAW_BUS.frames_sent"}));
    fed.hello(2, make_schema({"lin.BODY_LIN.frames_received", "lin.BODY_LIN.frames_sent"}));
    fed.hello(3, make_schema({"lin.BODY_LIN.frames_received", "lin.BODY_LIN.frames_sent"}));
    fed.hello(4, make_schema({"eth.ETH_BUS.frames_received", "eth.ETH_BUS.frames_sent"}));
    fed.hello(5, make_schema({"eth.ETH_BUS.frames_received", "eth.ETH_BUS.frames_sent"}));

    fed.put(0, sample(90ms, 0, 5), 90ms);
    fed.put(1, sample(90ms, 5, 0), 90ms);
    fed.put(2, sample(90ms, 2, 6), 90ms);
    fed.put(3, sample(90ms, 4, 2), 90ms);
    fed.put(4, sample(90ms, 0, 3), 90ms);
    fed.put(5, sample(90ms, 3, 0), 90ms);

    check_text(said(fed.finish(100)),
               "before 100\n"
               "RAW_BUS (can) counted 2 senders 1 receivers 1 delivered yes\n"
               "  CanA counted at 90 sent 5 received 0\n"
               "  CanB counted at 90 sent 0 received 5\n"
               "BODY_LIN (lin) counted 2 senders 2 receivers 2 delivered yes\n"
               "  LinM counted at 90 sent 6 received 2\n"
               "  LinS counted at 90 sent 2 received 4\n"
               "ETH_BUS (ethernet) counted 2 senders 1 receivers 1 delivered yes\n"
               "  EthA counted at 90 sent 3 received 0\n"
               "  EthB counted at 90 sent 0 received 3\n");
}

TEST_CASE(traffic_sums_j1939_and_raw_can_on_same_network)
{
    using vehicle_sil::runner::detail::traffic_schema;
    control::PeerInfo hybrid_peer;
    hybrid_peer.virtual_time = true;
    for (const char* name : {"j1939.BUS.frames_received", "j1939.BUS.frames_sent", "can.BUS.frames_received",
                             "can.BUS.frames_sent"})
    {
        control::VariableInfo v;
        v.name = name;
        v.type = control::ValueType::Integer;
        v.causality = control::Causality::Output;
        hybrid_peer.schema.push_back(std::move(v));
    }

    // Both j1939.* and can.* pairs on BUS are summed into one participant row.
    {
        Fed fed(pair_plan());
        fed.hello(0, traffic_schema(hybrid_peer));
        fed.hello(1, counters("BUS"));
        auto snap_a = std::make_shared<control::Snapshot>();
        snap_a->time = at(90ms);
        snap_a->sequence = 10;
        snap_a->values = {control::Value{std::int64_t{2}}, control::Value{std::int64_t{7}},
                          control::Value{std::int64_t{3}}, control::Value{std::int64_t{4}}};
        fed.put(0, snap_a, 90ms);
        fed.put(1, sample(90ms, 11, 5), 90ms);
        check_text(said(fed.finish(100)),
                   "before 100\n"
                   "BUS (can) counted 2 senders 2 receivers 2 delivered yes\n"
                   "  A counted at 90 sent 11 received 5\n"
                   "  B counted at 90 sent 5 received 11\n");
    }

    // If one of the pairs is remapped by variables:, the participant is marked Mapped rather than
    // reporting a partial sum.
    {
        control::PeerInfo mapped_peer = hybrid_peer;
        mapped_peer.schema.at(3).name = "custom.can.sent";
        mapped_peer.sources.assign(mapped_peer.schema.size(), std::string{});
        mapped_peer.sources.at(3) = "can.BUS.frames_sent";
        Fed fed(pair_plan());
        fed.hello(0, traffic_schema(mapped_peer));
        fed.hello(1, counters("BUS"));
        auto snap_a = std::make_shared<control::Snapshot>();
        snap_a->time = at(90ms);
        snap_a->sequence = 10;
        snap_a->values = {control::Value{std::int64_t{2}}, control::Value{std::int64_t{7}},
                          control::Value{std::int64_t{3}}, control::Value{std::int64_t{4}}};
        fed.put(0, snap_a, 90ms);
        fed.put(1, sample(90ms, 11, 5), 90ms);
        check_text(said(fed.finish(100)),
                   "before 100\n"
                   "BUS (can) counted 1 senders 1 receivers 1 delivered ?\n"
                   "  A mapped at - sent - received -\n"
                   "  B counted at 90 sent 5 received 11\n");
    }
}

TEST_CASE(run_samples_dynamic_availability_resend_other_var_reconnect_and_ahead_bound)
{
    using control::Availability;
    using control::AvailabilitySnapshot;
    using control::Causality;
    using control::ValueType;
    using control::VariableInfo;
    using namespace vehicle_sil::scenario;

    struct DummyPort final : ScenarioPort
    {
        std::uint64_t write(std::vector<control::PeerWrite>, SimTime) override { return 1; }
        void settle() override {}
        std::optional<control::OperationResult> result(std::uint64_t) override { return std::nullopt; }
        std::optional<control::OperationResult> wait_done(std::uint64_t) override { return std::nullopt; }
    };

    const auto make_schema = [](Availability initial) {
        std::vector<VariableInfo> schema;
        VariableInfo lever;
        lever.name = "aux.lever_pos";
        lever.type = ValueType::Real;
        lever.causality = Causality::Input;
        lever.availability = initial;
        lever.reports_availability = true;
        schema.push_back(std::move(lever));
        VariableInfo other;
        other.name = "aux.other_io";
        other.type = ValueType::Real;
        other.causality = Causality::Output;
        other.availability = initial;
        other.reports_availability = true;
        schema.push_back(std::move(other));
        return schema;
    };

    ScenarioCatalog cat;
    CatalogParticipant aux;
    aux.name = "AuxEcu";
    aux.step = 10ms;
    aux.wire_revision = 1;
    aux.describe_availability = true;
    aux.variables = make_schema(Availability::Unknown);
    cat.push_back(aux);

    const ScenarioRead read_inactive = read_scenario(
        "vehicle_sil_scenario: 2\n"
        "steps:\n"
        "  - expect: { AuxEcu.aux.lever_pos: { availability: inactive } }\n",
        cat);
    CHECK(read_inactive.scenario.has_value());
    const ScenarioRead read_active = read_scenario(
        "vehicle_sil_scenario: 2\n"
        "steps:\n"
        "  - expect: { AuxEcu.aux.lever_pos: { availability: active } }\n",
        cat);
    CHECK(read_active.scenario.has_value());

    control::Hub hub;
    TrafficPlan plan;
    RunSamples samples({"AuxEcu"}, plan, /*keep_history=*/true);
    SimTime now = at(0ms);
    samples.tap(hub, 10ms, [&now] { return now; });

    // Resend and unrelated variable transitions keep original availability_since_ms: -> 20 ms lever Active -> 500 ms other Inactive -> 1020 ms resend
    //      -> dynamic scenario at p = 1090 ms (origin = 1100 ms) fails with availability_ms = 1020, since = 20.
    {
        control::PeerHello hello;
        hello.participant = "AuxEcu";
        hello.incarnation = "inc1";
        hello.virtual_time = true;
        hello.step = 10ms;
        hello.sample_period = 10ms;
        hello.schema = make_schema(Availability::Unknown);
        const std::uint64_t conn = hub.agent_connected(hello, std::make_shared<FakeAgent::Link>());

        now = at(0ms);
        hub.agent_availability(conn, at(0ms), 0, {Availability::Unknown, Availability::Unknown});
        now = at(20ms);
        hub.agent_availability(conn, at(20ms), 1, {Availability::Active, Availability::Unknown});
        now = at(500ms);
        hub.agent_availability(conn, at(500ms), 2, {Availability::Active, Availability::Inactive});
        now = at(1020ms);
        hub.agent_availability(conn, at(1020ms), 2, {Availability::Active, Availability::Inactive});

        now = at(1090ms);
        std::vector<std::shared_ptr<const AvailabilitySnapshot>> avail_seeds;
        auto val_seeds = samples.dynamic_scenario_begins({"inc1"}, at(1090ms), &avail_seeds);
        CHECK_EQ(avail_seeds.size(), std::size_t{1});
        CHECK(avail_seeds[0] != nullptr);
        CHECK(avail_seeds[0]->time == at(1020ms));
        CHECK(avail_seeds[0]->since.at(0) == std::optional(at(20ms)));
        CHECK(avail_seeds[0]->since.at(1) == std::optional(at(500ms)));

        DummyPort port;
        EnginePeer peer{true, hello.schema};
        ScenarioEngine engine(*read_inactive.scenario, 10ms, port, {}, nullptr, std::nullopt, std::nullopt,
                              /*origin=*/at(1100ms));
        engine.begin_at(at(1090ms), {peer}, val_seeds, avail_seeds);
        CHECK(!engine.tick(at(1100ms)));
        CHECK(engine.tick(at(1110ms)));

        const ScenarioRun& run = engine.run();
        CHECK(run.status == ScenarioStatus::Failed);
        CHECK(run.steps[0].code == "scenario-failed");
        CHECK(run.steps[0].at == std::optional(at(1100ms)));
        check_text(run.steps[0].message,
                   "not true at 1100 ms: AuxEcu.aux.lever_pos availability inactive, "
                   "but its availability was active (since 20 ms, last seen at 1020 ms)");
        CHECK(run.steps[0].failure.has_value());
        const auto& fc = run.steps[0].failure->conditions[0];
        CHECK(fc.expected_availability == std::optional(Availability::Inactive));
        CHECK(fc.actual_availability == std::optional(Availability::Active));
        CHECK(fc.availability_ms == std::optional(at(1020ms)));
        CHECK(fc.availability_since_ms == std::optional(at(20ms)));
        CHECK(fc.availability_reason == std::optional(AvailabilityReason::Mismatch));
        samples.scenario_ends();

        // Disconnect old incarnation, reconnect new incarnation with Hello(initial = Active) only
        // (no step report yet) -> neither Active nor Inactive passes.
        now = at(1200ms);
        hub.agent_disconnected(conn);

        control::PeerHello hello2 = hello;
        hello2.incarnation = "inc2";
        hello2.schema = make_schema(Availability::Active);
        now = at(1300ms);
        const std::uint64_t conn2 = hub.agent_connected(hello2, std::make_shared<FakeAgent::Link>());

        for (const Scenario* sc : {&*read_active.scenario, &*read_inactive.scenario})
        {
            std::vector<std::shared_ptr<const AvailabilitySnapshot>> a_seeds;
            auto v_seeds = samples.dynamic_scenario_begins({"inc2"}, at(1390ms), &a_seeds);
            CHECK_EQ(a_seeds.size(), std::size_t{1});
            CHECK(a_seeds[0] == nullptr);

            EnginePeer peer2{true, hello2.schema};
            ScenarioEngine eng(*sc, 10ms, port, {}, nullptr, std::nullopt, std::nullopt, /*origin=*/at(1400ms));
            eng.begin_at(at(1390ms), {peer2}, v_seeds, a_seeds);
            CHECK(!eng.tick(at(1400ms)));
            CHECK(eng.tick(at(1410ms)));
            const ScenarioRun& r = eng.run();
            CHECK(r.status == ScenarioStatus::Failed);
            const auto& c = r.steps[0].failure->conditions[0];
            CHECK(!c.actual_availability.has_value());
            CHECK(!c.availability_ms.has_value());
            CHECK(!c.availability_since_ms.has_value());
            CHECK(c.availability_reason == std::optional(AvailabilityReason::NoSampleYet));
            samples.scenario_ends();
        }

        // Bounded ahead avail_history (TrafficLatest::kMaxAhead == 64) while preserving < controller seed.
        now = at(1500ms);
        hub.agent_availability(conn2, at(1490ms), 0, {Availability::Active, Availability::Active});
        for (std::uint64_t k = 0; k < 100; ++k)
        {
            const auto t = std::chrono::milliseconds(1500 + static_cast<long long>(k) * 10);
            hub.agent_availability(conn2, at(t), k + 1, {Availability::Active, Availability::Active});
        }
        std::vector<std::shared_ptr<const AvailabilitySnapshot>> bounded_seeds;
        static_cast<void>(samples.dynamic_scenario_begins({"inc2"}, at(1500ms), &bounded_seeds));
        CHECK(bounded_seeds[0] != nullptr);
        CHECK(bounded_seeds[0]->time == at(1490ms)); // < controller seed preserved
        const auto queued = samples.take_availability();
        CHECK_EQ(queued.size(), TrafficLatest::kMaxAhead);
        CHECK(queued.back().second->time == at(2490ms));
        samples.scenario_ends();
    }

    samples.untap();
}

TEST_CASE(run_samples_same_incarnation_link_replacement_clears_dynamic_seeds)
{
    using control::Availability;
    using control::AvailabilitySnapshot;
    using control::Causality;
    using control::ValueType;
    using control::VariableInfo;

    const auto make_schema = []() {
        VariableInfo lever;
        lever.name = "aux.lever_pos";
        lever.type = ValueType::Real;
        lever.causality = Causality::Input;
        lever.availability = Availability::Unknown;
        lever.reports_availability = true;
        return std::vector<VariableInfo>{lever};
    };

    TrafficPlan plan;
    plan.participants = {{"AuxEcu", true, false, {}}};

    control::Hub hub;
    RunSamples samples({"AuxEcu"}, plan, /*keep_history=*/true);
    SimTime now = at(0ms);
    samples.tap(hub, 10ms, [&]() { return now; });

    control::PeerHello hello;
    hello.participant = "AuxEcu";
    hello.incarnation = "same-inc";
    hello.schema = make_schema();
    hello.step = 10ms;

    // Connection c1 publishes live sample and availability at 20 ms.
    const std::uint64_t c1 = hub.agent_connected(hello, std::make_shared<FakeAgent::Link>());
    now = at(20ms);
    hub.agent_values(c1, control::Snapshot{at(20ms), 1, {0.5}});
    hub.agent_availability(c1, at(20ms), 1, {Availability::Active});

    // Begin a scenario on "same-inc" to confirm direct link replacement does NOT emit a fake disconnect.
    samples.scenario_begins({"same-inc"}, /*capture_availability=*/true);

    // Direct link replacement: c2 connects with the SAME incarnation while c1 is still connected.
    now = at(30ms);
    const std::uint64_t c2 = hub.agent_connected(hello, std::make_shared<FakeAgent::Link>());
    CHECK(c2 != c1);
    hub.agent_disconnected(c1);
    const auto active_events = samples.take_scenario_events();
    CHECK(active_events.disconnects.empty());
    samples.scenario_ends();

    // Dynamic scenario starting before c2's first step must NOT seed stale c1 value or availability.
    std::vector<std::shared_ptr<const AvailabilitySnapshot>> a_seeds;
    const auto v_seeds = samples.dynamic_scenario_begins({"same-inc"}, at(40ms), &a_seeds);
    CHECK_EQ(v_seeds.size(), std::size_t{1});
    CHECK(v_seeds[0] == nullptr);
    CHECK_EQ(a_seeds.size(), std::size_t{1});
    CHECK(a_seeds[0] == nullptr);
    const auto queued = samples.take_scenario_events();
    CHECK(queued.samples.empty());
    CHECK(queued.availability.empty());
    CHECK(queued.disconnects.empty());
    samples.scenario_ends();

    // Once c2 publishes its own step, dynamic seeding sees c2's fresh state.
    now = at(50ms);
    hub.agent_values(c2, control::Snapshot{at(50ms), 2, {0.75}});
    hub.agent_availability(c2, at(50ms), 2, {Availability::Inactive});
    std::vector<std::shared_ptr<const AvailabilitySnapshot>> fresh_a_seeds;
    const auto fresh_v_seeds = samples.dynamic_scenario_begins({"same-inc"}, at(60ms), &fresh_a_seeds);
    CHECK(fresh_v_seeds[0] != nullptr);
    CHECK(fresh_v_seeds[0]->time == at(50ms));
    CHECK(fresh_a_seeds[0] != nullptr);
    CHECK(fresh_a_seeds[0]->time == at(50ms));
    CHECK(fresh_a_seeds[0]->states[0] == Availability::Inactive);
    samples.scenario_ends();
    samples.untap();
}

TEST_CASE(run_samples_take_scenario_events_atomic_ordering)
{
    using control::Availability;
    using control::Causality;
    using control::ValueType;
    using control::VariableInfo;
    using scenario::CatalogParticipant;
    using scenario::EnginePeer;
    using scenario::ScenarioCatalog;
    using scenario::ScenarioEngine;
    using scenario::ScenarioPort;
    using scenario::ScenarioRead;
    using scenario::TimelineRecord;

    struct NullPort final : ScenarioPort
    {
        std::uint64_t write(std::vector<control::PeerWrite>, SimTime) override { return 1; }
        void settle() override {}
        std::optional<control::OperationResult> result(std::uint64_t) override { return std::nullopt; }
        std::optional<control::OperationResult> wait_done(std::uint64_t) override { return std::nullopt; }
    };

    VariableInfo lever;
    lever.name = "aux.lever_pos";
    lever.type = ValueType::Real;
    lever.causality = Causality::Input;
    lever.availability = Availability::Unknown;
    lever.reports_availability = true;

    ScenarioCatalog cat;
    CatalogParticipant p;
    p.name = "AuxEcu";
    p.step = 10ms;
    p.wire_revision = 1;
    p.describe_availability = true;
    p.variables = {lever};
    cat.push_back(p);

    const ScenarioRead read = scenario::read_scenario(
        "vehicle_sil_scenario: 2\n"
        "samples: as_sent\n"
        "steps:\n"
        "  - at_ms: 1000\n"
        "    expect: { AuxEcu.aux.lever_pos: { availability: active } }\n",
        cat);
    CHECK(read.scenario.has_value());

    TrafficPlan plan;
    plan.participants = {{"AuxEcu", true, false, {}}};

    // Repeatedly race Hub producer (values + availability + disconnect) against RunSamples::take_scenario_events()
    // feeding ScenarioEngine + TimelineRecord; series[].availability must remain strictly monotonic and end in null.
    for (int iter = 0; iter < 40; ++iter)
    {
        control::Hub hub;
        RunSamples samples({"AuxEcu"}, plan, /*keep_history=*/false);
        std::atomic<std::int64_t> now_ns{0};
        samples.tap(hub, 10ms, [&]() { return SimTime{SimDuration{now_ns.load(std::memory_order_acquire)}}; });

        control::PeerHello hello;
        hello.participant = "AuxEcu";
        hello.incarnation = "inc-" + std::to_string(iter);
        hello.schema = {lever};
        hello.step = 10ms;
        const std::uint64_t conn = hub.agent_connected(hello, std::make_shared<FakeAgent::Link>());
        samples.scenario_begins({hello.incarnation}, /*capture_availability=*/true);

        NullPort port;
        TimelineRecord record(*read.scenario);
        ScenarioEngine engine(*read.scenario, 10ms, port, {}, &record);
        engine.begin({EnginePeer{true, hello.schema}});

        std::atomic<bool> producer_done{false};
        std::thread producer([&]() {
            for (int step = 0; step < 5; ++step)
            {
                const auto t = std::chrono::milliseconds(step * 10);
                now_ns.store(to_ns(at(t)), std::memory_order_release);
                hub.agent_values(conn, control::Snapshot{at(t), static_cast<std::uint64_t>(step + 1), {0.1 * step}});
                hub.agent_availability(conn, at(t), static_cast<std::uint64_t>(step + 1),
                                       {step % 2 == 0 ? Availability::Unknown : Availability::Active});
            }
            now_ns.store(to_ns(at(50ms)), std::memory_order_release);
            hub.agent_disconnected(conn);
            producer_done.store(true, std::memory_order_release);
        });

        SimTime tick_t = at(0ms);
        while (!producer_done.load(std::memory_order_acquire))
        {
            auto ev = samples.take_scenario_events();
            for (auto& [idx, s] : ev.samples)
            {
                engine.sample(idx, std::move(s));
            }
            for (auto& [idx, a] : ev.availability)
            {
                engine.availability(idx, std::move(a));
            }
            for (const auto& d : ev.disconnects)
            {
                engine.peer_disconnected(d.participant, d.at);
            }
            if (!engine.over() && tick_t < at(100ms))
            {
                tick_t += 10ms;
                engine.tick(tick_t);
            }
            else
            {
                std::this_thread::yield();
            }
        }
        producer.join();

        auto tail_ev = samples.take_scenario_events();
        for (auto& [idx, s] : tail_ev.samples)
        {
            engine.sample(idx, std::move(s));
        }
        for (auto& [idx, a] : tail_ev.availability)
        {
            engine.availability(idx, std::move(a));
        }
        for (const auto& d : tail_ev.disconnects)
        {
            engine.peer_disconnected(d.participant, d.at);
        }
        CHECK(!engine.over());
        engine.stopped_at(std::max(tick_t + 10ms, at(100ms)));
        samples.scenario_ends();
        samples.untap();

        bool checked = false;
        for (const auto& ser : record.series())
        {
            if (ser.sampled && ser.availability_watched)
            {
                CHECK(!ser.availability.empty());
                for (std::size_t k = 1; k < ser.availability.size(); ++k)
                {
                    CHECK(ser.availability[k - 1].at < ser.availability[k].at);
                }
                CHECK(!ser.availability.back().state.has_value());
                CHECK(ser.availability.back().at == at(50ms));
                checked = true;
            }
        }
        CHECK(checked);
    }
}

TEST_CASE(run_samples_generation_first_sample_preserves_reconnect_resets_restart_and_ignores_missing_seq1)
{
    struct NoopLink final : control::AgentLink
    {
        bool send(const control::Command&) override { return true; }
    };

    control::Hub hub;
    RunSamples samples({"A"}, TrafficPlan{});
    SimTime now = at(0ms);
    samples.tap(hub, 10ms, [&] { return now; });

    control::VariableInfo sig;
    sig.name = "x";
    sig.type = control::ValueType::Real;
    sig.causality = control::Causality::Output;

    // Before any sample: unobserved (nullptr), never 0.
    CHECK(samples.generation_first_sample(0, "inc0") == nullptr);
    CHECK(samples.generation_first_sample(0, "") == nullptr);
    CHECK(samples.generation_first_sample(1, "inc0") == nullptr);
    CHECK(samples.current_connection_first_sample(0, "inc0") == nullptr);
    CHECK_EQ(samples.observed_samples(0).count, std::uint64_t{0});

    // 1. Observed at time 0 (seq == 1) is clearly distinct from unobserved (nullptr).
    {
        control::PeerHello h0{"A", "inc0", {sig}, 4};
        const auto c0 = hub.agent_connected(h0, std::make_shared<NoopLink>());
        hub.agent_values(c0, control::Snapshot{at(0ms), 1, {1.0}});

        const auto gen0 = samples.generation_first_sample(0, "inc0");
        CHECK(gen0 != nullptr);
        CHECK(gen0->time == at(0ms));
        CHECK_EQ(gen0->sequence, std::uint64_t{1});
        CHECK(samples.generation_first_sample(0, "other") == nullptr);
        CHECK(samples.current_connection_first_sample(0, "inc0") != nullptr);
        CHECK_EQ(samples.observed_samples(0).count, std::uint64_t{1});
        CHECK(samples.observed_samples(0).first != nullptr);
        CHECK(samples.observed_samples(0).first->time == at(0ms));
    }

    // 2. New generation (inc1) emitting seq == 1 at 55ms, then same-generation reconnect (inc1, conn2):
    //    disconnect/reconnect clear current_connection_first_sample, while preserving generation_first_sample == 55ms.
    {
        control::PeerHello h1{"A", "inc1", {sig}, 4};
        const auto c1 = hub.agent_connected(h1, std::make_shared<NoopLink>());
        // Before inc1 emits its first sample, querying inc1 returns nullptr (never stuck at inc0's 0ms).
        CHECK(samples.generation_first_sample(0, "inc1") == nullptr);

        now = at(55ms);
        hub.agent_values(c1, control::Snapshot{at(55ms), 1, {2.0}});
        const auto gen1 = samples.generation_first_sample(0, "inc1");
        CHECK(gen1 != nullptr);
        CHECK(gen1->time == at(55ms));
        CHECK_EQ(gen1->sequence, std::uint64_t{1});
        CHECK(samples.current_connection_first_sample(0, "inc1") != nullptr);
        CHECK(samples.current_connection_first_sample(0, "inc1")->time == at(55ms));

        // Disconnect clears current_connection_first_sample, preserves generation_first_sample.
        hub.agent_disconnected(c1);
        CHECK(samples.current_connection_first_sample(0, "inc1") == nullptr);
        const auto gen1_after_disc = samples.generation_first_sample(0, "inc1");
        CHECK(gen1_after_disc != nullptr);
        CHECK(gen1_after_disc->time == at(55ms));

        // Same-generation reconnect (inc1, new conn c2): preserves generation_first_sample == 55ms.
        const auto c2 = hub.agent_connected(h1, std::make_shared<NoopLink>());
        CHECK(c2 != c1);
        CHECK(samples.current_connection_first_sample(0, "inc1") == nullptr);
        const auto gen1_after_reconn = samples.generation_first_sample(0, "inc1");
        CHECK(gen1_after_reconn != nullptr);
        CHECK(gen1_after_reconn->time == at(55ms));

        // Next sample on c2 (seq == 2 at 75ms) sets current_connection_first_sample to 75ms,
        // while generation_first_sample remains anchored at 55ms (seq == 1).
        now = at(75ms);
        hub.agent_values(c2, control::Snapshot{at(75ms), 2, {3.0}});
        CHECK(samples.current_connection_first_sample(0, "inc1") != nullptr);
        CHECK(samples.current_connection_first_sample(0, "inc1")->time == at(75ms));
        const auto gen1_after_next = samples.generation_first_sample(0, "inc1");
        CHECK(gen1_after_next != nullptr);
        CHECK(gen1_after_next->time == at(55ms));
        CHECK_EQ(gen1_after_next->sequence, std::uint64_t{1});

        // Direct same-incarnation replacement (without explicit disconnect; triggers reconnect_tap):
        // clears current_connection_first_sample, still preserves generation_first_sample == 55ms.
        const auto c2b = hub.agent_connected(h1, std::make_shared<NoopLink>());
        CHECK(c2b != c2);
        CHECK(samples.current_connection_first_sample(0, "inc1") == nullptr);
        const auto gen1_after_direct_reconn = samples.generation_first_sample(0, "inc1");
        CHECK(gen1_after_direct_reconn != nullptr);
        CHECK(gen1_after_direct_reconn->time == at(55ms));
    }

    // 3. New generation (inc2) missing seq == 1 (first received sample has seq == 2 at 540ms):
    //    generation_first_sample resets on incarnation switch and stays nullptr (never guessed as 540ms).
    {
        control::PeerHello h2{"A", "inc2", {sig}, 4};
        const auto c3 = hub.agent_connected(h2, std::make_shared<NoopLink>());
        CHECK(samples.generation_first_sample(0, "inc2") == nullptr);

        now = at(540ms);
        hub.agent_values(c3, control::Snapshot{at(540ms), 2, {4.0}});
        CHECK(samples.generation_first_sample(0, "inc2") == nullptr);
        CHECK(samples.current_connection_first_sample(0, "inc2") != nullptr);
        CHECK(samples.current_connection_first_sample(0, "inc2")->time == at(540ms));
    }

    // 4. New generation (inc3) emitting real seq == 1 at 805ms latches 805ms; run-wide observed_samples stays intact.
    {
        control::PeerHello h3{"A", "inc3", {sig}, 4};
        const auto c4 = hub.agent_connected(h3, std::make_shared<NoopLink>());
        CHECK(samples.generation_first_sample(0, "inc3") == nullptr);

        now = at(805ms);
        hub.agent_values(c4, control::Snapshot{at(805ms), 1, {5.0}});
        now = at(825ms);
        hub.agent_values(c4, control::Snapshot{at(825ms), 2, {6.0}});

        const auto gen3 = samples.generation_first_sample(0, "inc3");
        CHECK(gen3 != nullptr);
        CHECK(gen3->time == at(805ms));
        CHECK_EQ(gen3->sequence, std::uint64_t{1});

        // Run-wide observed_samples remains intact across the entire run.
        const auto summary = samples.observed_samples(0);
        CHECK_EQ(summary.count, std::uint64_t{6});
        CHECK(summary.first != nullptr);
        CHECK(summary.first->time == at(0ms));
    }

    samples.untap();
}

TEST_CASE(run_samples_generation_first_sample_tracks_hub_across_no_sample_switches_aba_and_forget_peer)
{
    struct NoopLink final : control::AgentLink
    {
        bool send(const control::Command&) override { return true; }
    };

    auto hub_first_step = [](const control::Hub& hub, std::string_view peer) -> std::optional<SimTime> {
        for (const auto& info : hub.peers())
        {
            if (info.participant == peer)
            {
                return info.first_step;
            }
        }
        return std::nullopt;
    };

    control::VariableInfo sig;
    sig.name = "x";
    sig.type = control::ValueType::Real;
    sig.causality = control::Causality::Output;

    // 1. Non-ABA restart before new generation emits any sample: both old and new incarnation
    //    queries return nullptr (matching Hub), and new generation's seq == 1 latches cleanly.
    {
        control::Hub hub;
        RunSamples samples({"A"}, TrafficPlan{});
        SimTime now = at(0ms);
        samples.tap(hub, 10ms, [&] { return now; });

        control::PeerHello h1{"A", "inc1", {sig}, 4};
        const auto c1 = hub.agent_connected(h1, std::make_shared<NoopLink>());
        now = at(55ms);
        hub.agent_values(c1, control::Snapshot{at(55ms), 1, {1.0}});
        CHECK(hub_first_step(hub, "A") == std::optional(at(55ms)));
        CHECK(samples.generation_first_sample(0, "inc1") != nullptr);
        CHECK(samples.generation_first_sample(0, "inc1")->time == at(55ms));

        control::PeerHello h2{"A", "inc2", {sig}, 4};
        const auto c2 = hub.agent_connected(h2, std::make_shared<NoopLink>());
        CHECK(!hub_first_step(hub, "A").has_value());
        CHECK(samples.generation_first_sample(0, "inc1") == nullptr);
        CHECK(samples.generation_first_sample(0, "inc2") == nullptr);

        now = at(120ms);
        hub.agent_values(c2, control::Snapshot{at(120ms), 1, {2.0}});
        CHECK(hub_first_step(hub, "A") == std::optional(at(120ms)));
        CHECK(samples.generation_first_sample(0, "inc1") == nullptr);
        const auto gen2 = samples.generation_first_sample(0, "inc2");
        CHECK(gen2 != nullptr);
        CHECK(gen2->time == at(120ms));
        CHECK_EQ(gen2->sequence, std::uint64_t{1});

        samples.untap();
    }

    // 2. ABA direct replacement: inc1(seq=1 @ 55ms) -> inc2(no sample) -> inc1:
    //    before sample -> nullptr; seq=2 @ 75ms -> stays nullptr; fresh seq=1 @ 900ms -> latches 900ms.
    {
        control::Hub hub;
        RunSamples samples({"A"}, TrafficPlan{});
        SimTime now = at(0ms);
        samples.tap(hub, 10ms, [&] { return now; });

        control::PeerHello h1{"A", "inc1", {sig}, 4};
        control::PeerHello h2{"A", "inc2", {sig}, 4};

        const auto c1 = hub.agent_connected(h1, std::make_shared<NoopLink>());
        now = at(55ms);
        hub.agent_values(c1, control::Snapshot{at(55ms), 1, {1.0}});
        CHECK(samples.generation_first_sample(0, "inc1") != nullptr);

        static_cast<void>(hub.agent_connected(h2, std::make_shared<NoopLink>()));
        CHECK(!hub_first_step(hub, "A").has_value());
        CHECK(samples.generation_first_sample(0, "inc1") == nullptr);
        CHECK(samples.generation_first_sample(0, "inc2") == nullptr);

        // ABA back to inc1: unobserved before any sample, and remains unobserved on seq=2.
        const auto c3 = hub.agent_connected(h1, std::make_shared<NoopLink>());
        CHECK(!hub_first_step(hub, "A").has_value());
        CHECK(samples.generation_first_sample(0, "inc1") == nullptr);

        now = at(75ms);
        hub.agent_values(c3, control::Snapshot{at(75ms), 2, {2.0}});
        CHECK(!hub_first_step(hub, "A").has_value());
        CHECK(samples.generation_first_sample(0, "inc1") == nullptr);

        // Repeat ABA direct replacement where the returned inc1 emits its real seq=1 @ 900ms.
        static_cast<void>(hub.agent_connected(h2, std::make_shared<NoopLink>()));
        const auto c4 = hub.agent_connected(h1, std::make_shared<NoopLink>());
        CHECK(!hub_first_step(hub, "A").has_value());
        CHECK(samples.generation_first_sample(0, "inc1") == nullptr);

        now = at(900ms);
        hub.agent_values(c4, control::Snapshot{at(900ms), 1, {3.0}});
        CHECK(hub_first_step(hub, "A") == std::optional(at(900ms)));
        const auto gen = samples.generation_first_sample(0, "inc1");
        CHECK(gen != nullptr);
        CHECK(gen->time == at(900ms));
        CHECK_EQ(gen->sequence, std::uint64_t{1});

        samples.untap();
    }

    // 3. ABA via explicit disconnects: inc1(55ms) -> disc -> inc2 -> disc -> inc1(900ms).
    {
        control::Hub hub;
        RunSamples samples({"A"}, TrafficPlan{});
        SimTime now = at(0ms);
        samples.tap(hub, 10ms, [&] { return now; });

        control::PeerHello h1{"A", "inc1", {sig}, 4};
        control::PeerHello h2{"A", "inc2", {sig}, 4};

        const auto c1 = hub.agent_connected(h1, std::make_shared<NoopLink>());
        now = at(55ms);
        hub.agent_values(c1, control::Snapshot{at(55ms), 1, {1.0}});
        hub.agent_disconnected(c1);
        CHECK(samples.generation_first_sample(0, "inc1") != nullptr);
        CHECK(samples.generation_first_sample(0, "inc1")->time == at(55ms));

        const auto c2 = hub.agent_connected(h2, std::make_shared<NoopLink>());
        CHECK(samples.generation_first_sample(0, "inc1") == nullptr);
        CHECK(samples.generation_first_sample(0, "inc2") == nullptr);
        hub.agent_disconnected(c2);

        const auto c3 = hub.agent_connected(h1, std::make_shared<NoopLink>());
        CHECK(!hub_first_step(hub, "A").has_value());
        CHECK(samples.generation_first_sample(0, "inc1") == nullptr);

        now = at(900ms);
        hub.agent_values(c3, control::Snapshot{at(900ms), 1, {2.0}});
        CHECK(hub_first_step(hub, "A") == std::optional(at(900ms)));
        const auto gen = samples.generation_first_sample(0, "inc1");
        CHECK(gen != nullptr);
        CHECK(gen->time == at(900ms));
        CHECK_EQ(gen->sequence, std::uint64_t{1});

        samples.untap();
    }

    // 4. Hub::forget_peer() clears generation state; subsequent reconnect with same incarnation
    //    stays unobserved on seq=2 and latches cleanly on seq=1.
    {
        control::Hub hub;
        RunSamples samples({"A"}, TrafficPlan{});
        SimTime now = at(0ms);
        samples.tap(hub, 10ms, [&] { return now; });

        control::PeerHello h1{"A", "inc1", {sig}, 4};
        const auto c1 = hub.agent_connected(h1, std::make_shared<NoopLink>());
        now = at(55ms);
        hub.agent_values(c1, control::Snapshot{at(55ms), 1, {1.0}});
        hub.agent_disconnected(c1);
        CHECK(samples.generation_first_sample(0, "inc1") != nullptr);

        CHECK(hub.forget_peer("A"));
        CHECK(!hub_first_step(hub, "A").has_value());
        CHECK(samples.generation_first_sample(0, "inc1") == nullptr);

        // Reconnect with same incarnation and seq=2: both stay unobserved.
        const auto c2 = hub.agent_connected(h1, std::make_shared<NoopLink>());
        CHECK(samples.generation_first_sample(0, "inc1") == nullptr);
        now = at(75ms);
        hub.agent_values(c2, control::Snapshot{at(75ms), 2, {2.0}});
        CHECK(!hub_first_step(hub, "A").has_value());
        CHECK(samples.generation_first_sample(0, "inc1") == nullptr);

        // Forget again, reconnect with same incarnation, emit real seq=1 @ 900ms: latches 900ms.
        hub.agent_disconnected(c2);
        CHECK(hub.forget_peer("A"));
        const auto c3 = hub.agent_connected(h1, std::make_shared<NoopLink>());
        now = at(900ms);
        hub.agent_values(c3, control::Snapshot{at(900ms), 1, {3.0}});
        CHECK(hub_first_step(hub, "A") == std::optional(at(900ms)));
        const auto gen = samples.generation_first_sample(0, "inc1");
        CHECK(gen != nullptr);
        CHECK(gen->time == at(900ms));
        CHECK_EQ(gen->sequence, std::uint64_t{1});

        samples.untap();
    }

    // 5. Attaching RunSamples::tap() after Hub::agent_connected() (before seq=1) still latches
    //    generation_first_sample and preserves it across same-generation reconnect.
    {
        control::Hub hub;
        control::PeerHello h1{"A", "inc1", {sig}, 4};
        const auto c1 = hub.agent_connected(h1, std::make_shared<NoopLink>());

        RunSamples samples({"A"}, TrafficPlan{});
        SimTime now = at(55ms);
        samples.tap(hub, 10ms, [&] { return now; });
        CHECK(samples.generation_first_sample(0, "inc1") == nullptr);

        hub.agent_values(c1, control::Snapshot{at(55ms), 1, {1.0}});
        const auto gen1 = samples.generation_first_sample(0, "inc1");
        CHECK(gen1 != nullptr);
        CHECK(gen1->time == at(55ms));
        CHECK_EQ(gen1->sequence, std::uint64_t{1});

        // Same-generation reconnect preserves generation_first_sample.
        const auto c2 = hub.agent_connected(h1, std::make_shared<NoopLink>());
        CHECK(c2 != c1);
        CHECK(samples.current_connection_first_sample(0, "inc1") == nullptr);
        CHECK(samples.generation_first_sample(0, "inc1") != nullptr);
        CHECK(samples.generation_first_sample(0, "inc1")->time == at(55ms));

        samples.untap();
        // After untap(), generation_tap is cleared and further Hub changes do not mutate RunSamples.
        static_cast<void>(hub.agent_connected(control::PeerHello{"A", "inc2", {sig}, 4}, std::make_shared<NoopLink>()));
        CHECK(samples.generation_first_sample(0, "inc1") != nullptr);
    }
}
