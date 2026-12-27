// SPDX-License-Identifier: MIT
//
// The run (the runner library, without the launcher): judging what the run saw (assess_run()),
// the close of the connections, the start limit and the lines of the participants that the run
// writes. The start-boundary tests also start a helper process.

#include "run_support.hpp"
#include "run_controls_support.hpp"
#include "launch_test_util.hpp"

#include "vehicle_sil/runner/detail/run_detail.hpp"

#include "vehicle_sil/config/detail/check_words.hpp"
#include "vehicle_sil/runner/detail/run_close.hpp"
#include "vehicle_sil/runner/detail/run_words.hpp"
#include "run_can_recorder.hpp"
#include "run_connection.hpp"
#include "run_control.hpp"
#include "run_faults.hpp"
#include "run_notes.hpp"
#include "run_participants.hpp"
#include "run_scenario.hpp"
#include "run_start.hpp"
#include "run_watch.hpp"
#include "time_commands_internal.hpp"
#include "spawn_sleeper.hpp"
#include "vehicle_sil/runner/detail/run_samples.hpp"
#include "vehicle_sil/runner/detail/run_start_limit.hpp"
#include "silkit_test_util.hpp"

#include "vehicle_sil/control/hub.hpp"
#include "vehicle_sil/control/wire.hpp"
#include "vehicle_sil/control_silkit/agent_transport.hpp"
#include "vehicle_sil/control_silkit/hub_transport.hpp"
#include "vehicle_sil/core/participant_runtime.hpp"
#include "vehicle_sil/core/simulation_controller.hpp"

#include <silkit/SilKit.hpp>
#include <silkit/config/IParticipantConfiguration.hpp>
#include <silkit/services/can/ICanController.hpp>
#include <silkit/services/pubsub/all.hpp>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <csignal>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <future>
#include <initializer_list>
#include <iterator>
#include <memory>
#include <mutex>
#include <optional>
#include <random>
#include <string>
#include <system_error>
#include <thread>
#include <vector>

#ifdef _WIN32
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <csignal>
#include <cstring>
#include <fstream>
#include <sys/resource.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/un.h>
#include <unistd.h>
#ifdef __linux__
#include <sys/syscall.h>
#endif
#endif

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::runner;
using namespace vehicle_sil::scenario;
using namespace vehicle_sil::config;
using vehicle_sil::config::test::check_text;
using vehicle_sil::config::test::lines;
using vehicle_sil::process::ExitStatus;
using namespace vehicle_sil::runner::test::run_support;

namespace {

// Give each test its own directory without overwriting an earlier run's files.
struct StartBoundaryDirectory
{
    std::filesystem::path path;
    StartBoundaryDirectory()
    {
        do
        {
            path = std::filesystem::temp_directory_path() / ("vehicle-sil-start-boundary-" + std::to_string(std::random_device{}()));
        } while (!std::filesystem::create_directory(path));
    }
    ~StartBoundaryDirectory()
    {
        std::error_code ignored;
        std::filesystem::remove_all(path, ignored);
    }
};

void check_start_boundary(bool deadline)
{
    using namespace vehicle_sil::runner::detail;
    StartBoundaryDirectory dir;
    CheckReport check;
    check.file = "sim.yaml";
    check.config.emplace();
    ParticipantConfig child;
    child.name = deadline ? "Ghost" : "Child";
    child.describe = false;
    child.command = {VEHICLE_SIL_PROCESS_HELPER, "--pid-file", "child.pid", "--exit", "7"};
    check.config->participants.push_back(child);
    ParticipantResult childResult;
    childResult.status = ParticipantStatus::NotChecked;
    childResult.executable = VEHICLE_SIL_PROCESS_HELPER;
    check.participants.push_back(childResult);
    if (!deadline)
    {
        ParticipantConfig last;
        last.name = "Last";
        last.manual = true;
        last.describe = false;
        last.command = {VEHICLE_SIL_PROCESS_HELPER};
        check.config->participants.push_back(last);
        check.participants.push_back(childResult);
    }
    RunPlan plan = plan_run(check, nullptr, dir.path, RunChoices{});
    if (deadline)
    {
        // The internal plan makes the first check observe both the deadline and child exit.
        plan.start_timeout_ms = 0;
    }
    RunObservers observers;
    StopRequests stops;
    RunControls controls(stops);
    RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
    RunOutcome outcome = planned_outcome(plan);
    RunOutput output(ctx);
    RunControl control(ctx, output);
    RunSamples samples({}, {});
    RunCanRecorder can_recorder;
    RunParticipants participants(ctx, output, outcome, plan.base);
    RunFaultSimulator fault_sim(ctx, output);
    RunNotes notes(ctx, participants);
    RunScenario scenario(ctx, output, control, samples, can_recorder);
    RunRecorder recorder(ctx, control, samples, can_recorder);
    RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, participants, fault_sim, outcome);
    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = deadline ? std::vector<std::string>{"Ghost"} : std::vector<std::string>{"Child", "Last"};
    SimulationController controller(options);
    control_silkit::HubTransport transport(control.hub(), controller.runtime());

    std::unique_ptr<ParticipantRuntime> childStatus;
    std::unique_ptr<ParticipantRuntime> lastStatus;
    if (!deadline)
    {
        // This in-process participant supplies the Child status while the real child process
        // below exits separately, making both observations available in the first check.
        childStatus = std::make_unique<ParticipantRuntime>(ParticipantRuntimeOptions{"Child", registry.uri});
        childStatus->start(vehicle_sil::test::scaled_timeout(20s));
        CHECK(controller.runtime().wait_for_peer("Child", [](const PeerStatus& s) { return s.state.has_value(); },
                                                 vehicle_sil::test::scaled_timeout(20s)));
    }
    CHECK(participants.start_children(registry.uri, RunParticipants::Which::Others));
    const long pid = vehicle_sil::test::read_pid((dir.path / "child.pid").string(), 20s);
    CHECK(pid > 0);
    CHECK(vehicle_sil::test::wait_gone(pid, 20s));
    if (!deadline)
    {
        lastStatus = std::make_unique<ParticipantRuntime>(ParticipantRuntimeOptions{"Last", registry.uri});
        lastStatus->start(vehicle_sil::test::scaled_timeout(20s));
        CHECK(controller.runtime().wait_for_peer("Last", [](const PeerStatus& s) { return s.state.has_value(); },
                                                 vehicle_sil::test::scaled_timeout(20s)));
        CHECK(controller.missing_participants().empty());
    }
    CHECK(!start.wait_for_start(controller, transport));
    CHECK(!controller.runtime().started());
    CHECK(outcome.participants[0].ending == Ending::ExitedBeforeStart);
    if (deadline)
    {
        CHECK(outcome.start.timed_out);
        CHECK(outcome.participants[0].missing_at_start);
        CHECK(outcome.end.failed_participant.empty());
        std::vector<std::string> childFindings;
        for (const Finding& finding : assess_run(outcome))
        {
            if (finding.participant == "Ghost")
            {
                childFindings.push_back(finding.code);
            }
        }
        CHECK(childFindings == std::vector<std::string>{"ended-before-start"});
    }
    else
    {
        CHECK(!outcome.start.timed_out);
        CHECK(outcome.end.failed_participant == "Child");
    }
}

} // namespace

TEST_CASE(a_child_exit_takes_priority_when_the_last_participant_has_joined)
{
    check_start_boundary(false);
}

TEST_CASE(a_child_exit_and_start_deadline_in_the_same_check_keep_the_existing_findings)
{
    check_start_boundary(true);
}

TEST_CASE(scenario_watch_keeps_controller_completion_ahead_when_already_stopping)
{
    using namespace vehicle_sil::runner::detail;
    using State = ScenarioWatchWait::State;
    for (bool finishes : {false, true})
    {
        auto now = std::chrono::steady_clock::time_point{};
        std::vector<std::chrono::milliseconds> waits;
        ScenarioWatchWait wait;
        wait.now = [&] { return now; };
        wait.scenario = [&](std::chrono::milliseconds timeout) {
            CHECK(timeout == 20ms);
            now += 5ms;
            return true;
        };
        wait.stopping = [] { return true; };
        wait.controller = [&](std::chrono::milliseconds duration) -> std::optional<State> {
            waits.push_back(duration);
            if (duration > 0ms && finishes)
            {
                return State::Shutdown;
            }
            return std::nullopt;
        };
        const auto result = wait_scenario_watch(wait, 20ms);
        CHECK(result.has_value() == finishes);
        if (finishes)
        {
            CHECK(*result == State::Shutdown);
        }
        CHECK((waits == std::vector<std::chrono::milliseconds>{0ms, 15ms}));
    }
    // While still running, completion is handled immediately; no second poll is spent.
    auto now = std::chrono::steady_clock::time_point{};
    std::vector<std::chrono::milliseconds> waits;
    ScenarioWatchWait wait;
    wait.now = [&] { return now; };
    wait.scenario = [&](std::chrono::milliseconds) { now += 5ms; return true; };
    wait.stopping = [] { return false; };
    wait.controller = [&](std::chrono::milliseconds duration) -> std::optional<State> {
        waits.push_back(duration);
        return std::nullopt;
    };
    CHECK(!wait_scenario_watch(wait, 20ms));
    CHECK((waits == std::vector<std::chrono::milliseconds>{0ms, 0ms}));

    // An already finished controller wins without waiting for a scenario.
    bool scenarioSeen = false;
    wait.controller = [](std::chrono::milliseconds) -> std::optional<State> { return State::Shutdown; };
    wait.scenario = [&](std::chrono::milliseconds) { scenarioSeen = true; return true; };
    CHECK(wait_scenario_watch(wait, 20ms) == State::Shutdown);
    CHECK(!scenarioSeen);

    // A timeout does not trigger the stopping path. A fractional remainder rounds up.
    waits.clear();
    wait.controller = [&](std::chrono::milliseconds duration) -> std::optional<State> {
        waits.push_back(duration);
        return std::nullopt;
    };
    wait.stopping = [] { return true; };
    wait.scenario = [&](std::chrono::milliseconds) { now += 20ms; return false; };
    CHECK(!wait_scenario_watch(wait, 20ms));
    CHECK((waits == std::vector<std::chrono::milliseconds>{0ms, 0ms}));
    waits.clear();
    wait.scenario = [&](std::chrono::milliseconds) { now += 5ms + 500us; return true; };
    CHECK(!wait_scenario_watch(wait, 20ms));
    CHECK((waits == std::vector<std::chrono::milliseconds>{0ms, 15ms}));
    waits.clear();
    wait.scenario = [&](std::chrono::milliseconds) { now += 20ms; return true; };
    CHECK(!wait_scenario_watch(wait, 20ms));
    CHECK((waits == std::vector<std::chrono::milliseconds>{0ms, 0ms}));
}

TEST_CASE(scenario_completion_notification_survives_both_wait_orders)
{
    using namespace vehicle_sil::runner::detail;
    CheckReport check;
    check.file = "sim.yaml";
    check.config.emplace();
    ParticipantConfig member;
    member.name = "Member";
    check.config->participants.push_back(member);
    check.participants.emplace_back();
    RunPlan plan = plan_run(check, nullptr, ".", RunChoices{});
    RunObservers observers;
    StopRequests stops;
    RunControls controls(stops);
    Scenario read;
    RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, &read, controls, controls.time()};
    RunOutcome outcome = planned_outcome(plan);
    RunOutput output(ctx);
    RunControl control(ctx, output);
    RunSamples samples({}, {});
    RunCanRecorder can_recorder;
    RunScenario scenario(ctx, output, control, samples, can_recorder);
    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"Member"};
    SimulationController controller(options);

    std::uint64_t generation = 0;
    std::promise<void> entering;
    auto waiting = std::async(std::launch::async, [&] {
        return scenario.wait_for_completion(generation, 5s, [&] { entering.set_value(); });
    });
    CHECK(entering.get_future().wait_for(vehicle_sil::test::scaled_timeout(1s)) == std::future_status::ready);
    CHECK(waiting.wait_for(20ms) == std::future_status::timeout);
    // No engine was prepared: this is the completion path when a scenario could not begin.
    scenario.start(controller, outcome);
    CHECK(waiting.wait_for(vehicle_sil::test::scaled_timeout(1s)) == std::future_status::ready);
    CHECK(waiting.get());
    CHECK(scenario.over());
    CHECK_EQ(generation, std::uint64_t{1});
    std::uint64_t earlier = 0;
    CHECK(scenario.wait_for_completion(earlier, 5s)); // notification before this wait
    CHECK_EQ(earlier, std::uint64_t{1});
    auto next = std::async(std::launch::async, [&] { return scenario.wait_for_completion(generation, 5s); });
    CHECK(next.wait_for(20ms) == std::future_status::timeout); // an observed notification does not spin
    scenario.start(controller, outcome);
    CHECK(next.wait_for(vehicle_sil::test::scaled_timeout(1s)) == std::future_status::ready);
    CHECK(next.get());
    CHECK_EQ(generation, std::uint64_t{2});
}

TEST_CASE(a_timeline_that_dropped_points_or_was_not_written_is_said)
{
    // A record of one sampled variable that keeps 2 points, given 5 samples of 5 values.
    Scenario scenario;
    scenario.variables.resize(1);
    scenario.steps.resize(1);
    scenario.steps[0].conditions.resize(1);
    const auto record = [&scenario](int samples) {
        auto out = std::make_shared<TimelineRecord>(scenario, TimelineLimits{2, 100});
        for (int i = 0; i < samples; ++i)
        {
            out->sampled(0, SimTime{std::chrono::milliseconds(10 * i)}, control::Value{std::int64_t{i}});
        }
        out->close(SimTime{std::chrono::milliseconds(100)});
        return out;
    };
    RunOutcome o = passed_run();
    o.scenario.timeline = "out/t.json";
    o.scenario.timeline_record = record(5);
    check_text(lines(assess_run(o)),
               "N 0 timeline-limit: the timeline out/t.json does not have the whole run: 3 older points were dropped at its "
               "limits (the newest points, up to the end of the scenario, are all there). limits.dropped in the file says of "
               "which series and of which time; for a file with every point, record a shorter scenario\n");
    o.scenario.timeline_record = record(3);
    CHECK(lines(assess_run(o)).find("1 older point was dropped") != std::string::npos);
    // Nothing dropped, and a record without a file (no --timeline): nothing is said.
    o.scenario.timeline_record = record(2);
    check_text(lines(assess_run(o)), "");
    o.scenario.timeline_record = record(5);
    o.scenario.timeline.clear();
    check_text(lines(assess_run(o)), "");
    // The file could not be written: an error, whatever the scenario made.
    o.scenario.timeline = "out/t.json";
    o.scenario.timeline_record = record(2);
    o.scenario.timeline_error = "writing 10 bytes to it failed (is the disk full?)";
    check_text(lines(assess_run(o)),
               "E 0 timeline-write: the timeline out/t.json could not be written: writing 10 bytes to it failed (is the disk "
               "full?); what is in the file is not complete: do not use it. The scenario's result is not changed by this. Make "
               "room on the disk, or name another file with --timeline, and run again\n");
}

TEST_CASE(a_timeline_that_dropped_ecu_events_emits_timeline_limit_note)
{
    Scenario scenario;
    scenario.variables.resize(1);
    scenario.steps.resize(1);
    scenario.steps[0].conditions.resize(1);

    // 1. Events evicted at timeline limits alone -> timeline-limit note naming limits.events_dropped.
    {
        TimelineLimits lim;
        lim.events_per_participant = 2;
        lim.events_total = 10;
        auto rec = std::make_shared<TimelineRecord>(scenario, lim);
        rec->enable_events();
        for (int i = 0; i < 5; ++i)
        {
            rec->event("Engine", SimTime{std::chrono::milliseconds(10 * i)}, control::EventLevel::Info,
                       "ev " + std::to_string(i));
        }
        rec->close(SimTime{std::chrono::milliseconds(100)});
        CHECK_EQ(rec->dropped_events(), std::uint64_t{3});
        CHECK(rec->dropped_any());

        RunOutcome o = passed_run();
        o.scenario.timeline = "out/events.json";
        o.scenario.timeline_record = rec;
        const std::string out = lines(assess_run(o));
        CHECK(out.find("N 0 timeline-limit:") != std::string::npos);
        CHECK(out.find("3 events were dropped") != std::string::npos);
        CHECK(out.find("limits.events_dropped") != std::string::npos);
    }

    // 2. Agent-dropped events alone also trigger timeline-limit note.
    {
        auto rec = std::make_shared<TimelineRecord>(scenario);
        rec->enable_events();
        rec->note_agent_events_dropped("Engine", 1);
        rec->close(SimTime{std::chrono::milliseconds(100)});
        CHECK_EQ(rec->dropped_events(), std::uint64_t{1});

        RunOutcome o = passed_run();
        o.scenario.timeline = "out/events.json";
        o.scenario.timeline_record = rec;
        const std::string out = lines(assess_run(o));
        CHECK(out.find("N 0 timeline-limit:") != std::string::npos);
        CHECK(out.find("1 event was dropped") != std::string::npos);
    }

    // 3. Both points and events dropped -> combined timeline-limit note naming both limits.dropped and limits.events_dropped.
    {
        TimelineLimits lim;
        lim.points_per_series = 2;
        lim.points_total = 100;
        lim.events_per_participant = 1;
        lim.events_total = 10;
        auto rec = std::make_shared<TimelineRecord>(scenario, lim);
        rec->enable_events();
        for (int i = 0; i < 4; ++i)
        {
            rec->sampled(0, SimTime{std::chrono::milliseconds(10 * i)}, control::Value{std::int64_t{i}});
            rec->event("Engine", SimTime{std::chrono::milliseconds(10 * i)}, control::EventLevel::Warning,
                       "w " + std::to_string(i));
        }
        rec->close(SimTime{std::chrono::milliseconds(100)});
        RunOutcome o = passed_run();
        o.scenario.timeline = "out/both.json";
        o.scenario.timeline_record = rec;
        const std::string out = lines(assess_run(o));
        CHECK(out.find("N 0 timeline-limit:") != std::string::npos);
        CHECK(out.find("2 older points and 3 ECU events were dropped") != std::string::npos);
        CHECK(out.find("limits.dropped and limits.events_dropped") != std::string::npos);
    }
}

TEST_CASE(a_timeline_that_dropped_can_frames_or_untimed_can_emits_timeline_limit_note)
{
    Scenario scenario;
    scenario.variables.resize(1);
    scenario.steps.resize(1);
    scenario.steps[0].conditions.resize(1);

    // 1. CAN frames evicted at timeline limits -> timeline-limit note naming limits.can_dropped.
    {
        TimelineLimits lim;
        lim.can_frames_per_network = 2;
        lim.can_frames_total = 10;
        auto rec = std::make_shared<TimelineRecord>(scenario, lim);
        rec->enable_can();
        const std::array<std::uint8_t, 2> payload{0x12, 0x34};
        for (int i = 0; i < 5; ++i)
        {
            rec->can_frame("CAN1", SimTime{std::chrono::milliseconds(10 * i)}, 0x100u + static_cast<std::uint32_t>(i),
                           false, false, false, 2, payload);
        }
        rec->close(SimTime{std::chrono::milliseconds(100)});
        CHECK_EQ(rec->dropped_can(), std::uint64_t{3});
        CHECK_EQ(rec->untimed_can_dropped(), std::uint64_t{0});
        CHECK(rec->dropped_any());

        RunOutcome o = passed_run();
        o.scenario.timeline = "out/can.json";
        o.scenario.timeline_record = rec;
        const std::string out = lines(assess_run(o));
        CHECK(out.find("N 0 timeline-limit:") != std::string::npos);
        CHECK(out.find("3 older CAN frames were dropped") != std::string::npos);
        CHECK(out.find("limits.can_dropped in the file says where and why") != std::string::npos);
    }

    // 2. Untimed CAN frames (timestamp < 0) alone trigger timeline-limit note.
    {
        auto rec = std::make_shared<TimelineRecord>(scenario);
        rec->enable_can();
        rec->note_untimed_can_dropped("CAN1", 2);
        rec->close(SimTime{std::chrono::milliseconds(100)});
        CHECK_EQ(rec->dropped_can(), std::uint64_t{0});
        CHECK_EQ(rec->untimed_can_dropped(), std::uint64_t{2});
        CHECK(rec->dropped_any());

        RunOutcome o = passed_run();
        o.scenario.timeline = "out/can_untimed.json";
        o.scenario.timeline_record = rec;
        const std::string out = lines(assess_run(o));
        CHECK(out.find("N 0 timeline-limit:") != std::string::npos);
        CHECK(out.find("2 untimed CAN frames (timestamp < 0) were dropped") != std::string::npos);
        CHECK(out.find("limits.can_dropped in the file says where and why") != std::string::npos);
    }

    // 3. Points + CAN frames dropped together -> plural verb "say where and why".
    {
        TimelineLimits lim;
        lim.points_per_series = 2;
        lim.points_total = 100;
        lim.can_frames_per_network = 1;
        lim.can_frames_total = 10;
        auto rec = std::make_shared<TimelineRecord>(scenario, lim);
        rec->enable_can();
        const std::array<std::uint8_t, 2> payload{0xAB, 0xCD};
        for (int i = 0; i < 4; ++i)
        {
            rec->sampled(0, SimTime{std::chrono::milliseconds(10 * i)}, control::Value{std::int64_t{i}});
            rec->can_frame("CAN1", SimTime{std::chrono::milliseconds(10 * i)}, 0x200u + static_cast<std::uint32_t>(i),
                           false, false, false, 2, payload);
        }
        rec->close(SimTime{std::chrono::milliseconds(100)});

        RunOutcome o = passed_run();
        o.scenario.timeline = "out/points_and_can.json";
        o.scenario.timeline_record = rec;
        const std::string out = lines(assess_run(o));
        CHECK(out.find("N 0 timeline-limit:") != std::string::npos);
        CHECK(out.find("limits.dropped and limits.can_dropped in the file say where and why") != std::string::npos);
    }
}

TEST_CASE(run_can_recorder_rejects_untimed_frames_and_captures_virtual_time_frames)
{
    using namespace vehicle_sil::runner::detail;
    namespace sk = SilKit::Services::Can;

    // 1. Unit check: feed_for_test rejects negative timestamps without fabricating virtual time,
    //    captures timed frames with flags/payload on the live consumer (including standalone mode
    //    with ring_log == nullptr), and ignores frames before live_begins() or after untap().
    {
        RunCanRecorder rec;
        rec.initialize_for_test({"CAN1", "CAN2"}, RunCanRecorder::TapOptions{.live = true});
        CHECK(!rec.recording());

        sk::CanFrameEvent ev{};
        ev.timestamp = 10ms;
        ev.frame.canId = 0x18F00400u;
        ev.frame.flags = static_cast<sk::CanFrameFlagMask>(sk::CanFrameFlag::Ide);
        ev.frame.dlc = 8;
        const std::array<std::uint8_t, 8> bytes{0x01, 0x02, 0x03, 0x04, 0xAA, 0xBB, 0xCC, 0xDD};
        ev.frame.dataField = SilKit::Util::Span<const std::uint8_t>(bytes.data(), bytes.size());

        // Before live_begins(): ignored.
        rec.feed_for_test(0, ev);
        CHECK(rec.take_live().frames.empty());

        rec.live_begins();
        CHECK(rec.recording());
        CHECK(rec.live_recording());
        // Negative timestamp: dropped and counted, NEVER enqueued.
        sk::CanFrameEvent untimed = ev;
        untimed.timestamp = std::chrono::nanoseconds{-1};
        rec.feed_for_test(0, untimed);
        rec.feed_for_test(0, untimed);
        rec.feed_for_test(1, untimed);

        // Timed extended frame on CAN1 and timed standard RTR frame on CAN2.
        rec.feed_for_test(0, ev);
        sk::CanFrameEvent rtrEv{};
        rtrEv.timestamp = 25ms;
        rtrEv.frame.canId = 0x123u;
        rtrEv.frame.flags = static_cast<sk::CanFrameFlagMask>(sk::CanFrameFlag::Rtr);
        rtrEv.frame.dlc = 4;
        rec.feed_for_test(1, rtrEv);

        const RunCanRecorder::Taken taken = rec.take_live();
        CHECK_EQ(taken.untimed_dropped.size(), std::size_t{2});
        CHECK_EQ(taken.untimed_dropped[0], std::uint64_t{2});
        CHECK_EQ(taken.untimed_dropped[1], std::uint64_t{1});
        CHECK_EQ(taken.frames.size(), std::size_t{2});
        CHECK(taken.frames[0].at == SimTime{10ms});
        CHECK_EQ(taken.frames[0].net_idx, std::uint16_t{0});
        CHECK_EQ(taken.frames[0].id, 0x18F00400u);
        CHECK(taken.frames[0].extended() && !taken.frames[0].rtr() && !taken.frames[0].fd());
        CHECK_EQ(taken.frames[0].dlc, std::uint8_t{8});
        CHECK_EQ(taken.frames[0].data_len, std::uint8_t{8});
        CHECK_EQ(taken.frames[0].data[7], std::uint8_t{0xDD});

        CHECK(taken.frames[1].at == SimTime{25ms});
        CHECK_EQ(taken.frames[1].net_idx, std::uint16_t{1});
        CHECK_EQ(taken.frames[1].id, 0x123u);
        CHECK(!taken.frames[1].extended() && taken.frames[1].rtr() && !taken.frames[1].fd());
        CHECK_EQ(taken.frames[1].dlc, std::uint8_t{4});
        CHECK_EQ(taken.frames[1].data_len, std::uint8_t{0});

        // Second take_live() returns empty deltas.
        const RunCanRecorder::Taken empty = rec.take_live();
        CHECK(empty.frames.empty());
        CHECK_EQ(empty.untimed_dropped[0], std::uint64_t{0});
        CHECK_EQ(empty.untimed_dropped[1], std::uint64_t{0});

        // After untap(): ignored cleanly.
        rec.untap();
        CHECK(!rec.tapped());
        CHECK(!rec.recording());
        rec.feed_for_test(0, ev);
        CHECK(rec.take_live().frames.empty());
    }

    // 2. Real SIL Kit test: RunCanRecorder on a time-synchronized SimulationController (matching
    //    production RunnerImpl::run()) captures grounded virtual-timestamped frames from a
    //    synchronized sender into CanRingLog and live with exact timestamps, IDs, flags, seqs, and payloads.
    {
        vehicle_sil::unit::InProcessRegistry registry;
        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = registry.uri;
        ctrlOpts.required_participants = {"SyncSender"};
        ctrlOpts.time_control = TimeControlOptions{.step = 10ms};
        ctrlOpts.stop_at = 100ms;
        SimulationController controller(ctrlOpts);

        auto ring = std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN_SYNC"});
        RunCanRecorder recorder;
        recorder.tap(controller.runtime(), {"CAN_SYNC"},
                     RunCanRecorder::TapOptions{.live = true, .ring_log = ring});
        CHECK(recorder.tapped());
        controller.set_start_window([&recorder](const StartWindow&) {
            recorder.ring_begins(/*gated=*/false);
            recorder.live_begins();
        });

        ParticipantRuntime syncSender(
            vehicle_sil::unit::coordinated_options("SyncSender", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
        auto* syncCan = syncSender.participant().CreateCanController("CAN", "CAN_SYNC");
        syncSender.add_communication_ready_handler([syncCan] { syncCan->Start(); });
        const std::array<std::uint8_t, 4> syncData1{0xDE, 0xAD, 0xBE, 0xEF};
        const std::array<std::uint8_t, 2> syncData2{0x11, 0x22};
        syncSender.set_step_handler([syncCan, &syncData1, &syncData2](SimTime now, SimDuration) {
            if (now == SimTime{20ms})
            {
                sk::CanFrame frame{};
                frame.canId = 0x123u;
                frame.dlc = 4;
                frame.dataField = SilKit::Util::Span<const std::uint8_t>(syncData1.data(), syncData1.size());
                syncCan->SendFrame(frame);
            }
            else if (now == SimTime{50ms})
            {
                sk::CanFrame frame{};
                frame.canId = 0x18FF1000u;
                frame.flags = static_cast<sk::CanFrameFlagMask>(sk::CanFrameFlag::Ide);
                frame.dlc = 2;
                frame.dataField = SilKit::Util::Span<const std::uint8_t>(syncData2.data(), syncData2.size());
                syncCan->SendFrame(frame);
            }
        });

        vehicle_sil::unit::start_together(controller, {&syncSender}, 30s);
        const auto state = controller.wait_until_finished(vehicle_sil::test::scaled_timeout(30s));
        CHECK(state && *state == SilKit::Services::Orchestration::ParticipantState::Shutdown);

        recorder.ring_ends();
        const RunCanRecorder::Taken taken = recorder.take_live_and_end();
        recorder.untap();
        CHECK(!recorder.recording());

        CHECK_EQ(taken.frames.size(), std::size_t{2});
        CHECK_EQ(taken.frames[0].seq, std::uint64_t{1});
        CHECK(taken.frames[0].at == SimTime{20ms});
        CHECK_EQ(taken.frames[0].id, 0x123u);
        CHECK(!taken.frames[0].extended());
        CHECK_EQ(taken.frames[0].data_len, std::uint8_t{4});
        CHECK_EQ(taken.frames[0].data[0], std::uint8_t{0xDE});
        CHECK_EQ(taken.frames[1].seq, std::uint64_t{2});
        CHECK(taken.frames[1].at == SimTime{50ms});
        CHECK_EQ(taken.frames[1].id, 0x18FF1000u);
        CHECK(taken.frames[1].extended());
        CHECK_EQ(taken.frames[1].data_len, std::uint8_t{2});
        CHECK_EQ(taken.frames[1].data[1], std::uint8_t{0x22});
        CHECK(taken.untimed_dropped.size() == 1 && taken.untimed_dropped[0] == 0);
        const auto ret = ring->summary().retention;
        CHECK_EQ(ret.total_frames, std::uint64_t{2});
        CHECK_EQ(ret.retained_frames, std::uint64_t{2});
        CHECK_EQ(ret.untimed_dropped, std::uint64_t{0});
    }
}

TEST_CASE(after_scenario_pause_handover_freezes_timeline_preview_and_releases_can_ring_gating)
{
    using namespace vehicle_sil::runner::detail;
    namespace sk = SilKit::Services::Can;

    CheckReport check;
    check.file = "sim.yaml";
    check.config.emplace();
    ParticipantConfig member;
    member.name = "Member";
    check.config->participants.push_back(member);
    check.participants.emplace_back();
    NetworkConfig canNet;
    canNet.name = "CAN_HO";
    canNet.kind = NetworkKind::Can;
    check.config->networks.push_back(canNet);
    check.checked_after_scenario = AfterScenario::Pause;

    Scenario read;
    read.end_ms = 50;
    scenario::ScenarioCheck scCheck;
    scCheck.file = "s.yaml";
    scCheck.end_ms = 50;
    scCheck.scenario = read;

    RunChoices choices;
    choices.timeline = "handover.json";
    choices.record_can = true;
    choices.after_scenario = AfterScenario::Pause;
    RunPlan plan = plan_run(check, &scCheck, ".", choices);

    RunObservers observers;
    StopRequests stops;
    std::mutex stateMu;
    std::condition_variable stateCv;
    bool handedOver = false;
    RunControls::Observers ctrlObs;
    ctrlObs.on_state = [&](const RunState& s) {
        if (s.handed_over && s.paused)
        {
            const std::lock_guard lock(stateMu);
            handedOver = true;
            stateCv.notify_all();
        }
    };
    RunControls controls(stops, /*start_paused=*/false, std::move(ctrlObs), /*scenario=*/true);
    controls.set_control_server(true);
    controls.set_time_lock({});
    controls.set_phase(Phase::Running);

    RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, &read, controls, controls.time()};
    RunOutcome outcome = planned_outcome(plan);
    RunOutput output(ctx);
    RunControl control(ctx, output);
    RunSamples samples({"Member"}, TrafficPlan{});
    RunCanRecorder can_recorder;
    RunScenario scenario(ctx, output, control, samples, can_recorder);

    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"Member"};
    options.time_control = TimeControlOptions{.step = 10ms, .speed = std::nullopt};
    SimulationController controller(options);
    control_silkit::HubTransport transport(control.hub(), controller.runtime());

    auto ring = std::make_shared<can_log::CanRingLog>(plan.can_networks);
    can_recorder.tap(controller.runtime(), plan.can_networks, RunCanRecorder::TapOptions{.ring_log = ring});
    CHECK(can_recorder.tapped());
    scenario.prepare(10ms);
    attach_controller(controls.time(), controller, 10, std::nullopt);
    controller.guard_from(SimTime{});
    controller.set_start_window([&](const StartWindow&) {
        can_recorder.ring_begins(/*gated=*/true);
        scenario.begin(transport, [] { return false; });
    });

    ParticipantRuntime peer(
        vehicle_sil::unit::coordinated_options("Member", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
    auto* peerCan = peer.participant().CreateCanController("CAN", "CAN_HO");
    peer.add_communication_ready_handler([peerCan] { peerCan->Start(); });
    std::atomic<int> sentPostHandover{0};
    peer.set_step_handler([peerCan, &sentPostHandover](SimTime now, SimDuration) {
        const auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count();
        const std::array<std::uint8_t, 2> payload{static_cast<std::uint8_t>(ms & 0xFF), 0xA5};
        sk::CanFrame frame{};
        frame.canId = 0x321u;
        frame.dlc = 2;
        frame.dataField = SilKit::Util::Span<const std::uint8_t>(payload.data(), payload.size());
        peerCan->SendFrame(frame);
        if (now >= SimTime{50ms})
        {
            sentPostHandover.fetch_add(1, std::memory_order_relaxed);
        }
    });

    vehicle_sil::unit::start_together(controller, {&peer}, 30s);
    scenario.start(controller, outcome);

    // Wait for scenario pass + handover to manual pause at 50 ms.
    {
        std::unique_lock lock(stateMu);
        CHECK(stateCv.wait_for(lock, vehicle_sil::test::scaled_timeout(20s), [&] { return handedOver; }));
    }
    CHECK(controller.wait_until_paused(vehicle_sil::test::scaled_timeout(10s)) == std::optional<SimTime>(SimTime{50ms}));
    // Immediately after handover, CanRingLog stays active so bounded post-handover CAN capture continues.
    CHECK(can_recorder.ring_recording());

    // Advance manually by 80 ms (50..120 ms) while Member keeps sending CAN frames on every 10 ms step.
    controller.step(80ms);
    CHECK(controller.wait_until_paused(vehicle_sil::test::scaled_timeout(10s)) == std::optional<SimTime>(SimTime{130ms}));
    CHECK(sentPostHandover.load(std::memory_order_relaxed) >= 8);

    controls.time().detach();
    controller.stop("done");
    static_cast<void>(controller.wait_until_finished(vehicle_sil::test::scaled_timeout(20s)));
    peer.stop("done");

    WatchResult watched;
    watched.end = WatchEnd::Ended;
    watched.state = SilKit::Services::Orchestration::ParticipantState::Shutdown;
    scenario.finish(controller, watched, false, outcome);
    can_recorder.untap();

    CHECK(scenario.can_handover());
    CHECK(ring->summary().retention.total_frames >= std::uint64_t{13});
    CHECK(outcome.scenario.result.has_value());
    CHECK(outcome.scenario.result->status == scenario::ScenarioStatus::Passed);
    CHECK(outcome.scenario.timeline_record != nullptr);
    CHECK(outcome.scenario.timeline_record->recorded_to() == std::optional<SimTime>(SimTime{50ms}));
    // Timeline preview stayed frozen at pre-handover (< 50 ms: 0, 10, 20, 30, 40 ms); zero post-handover frames!
    CHECK_EQ(outcome.scenario.timeline_record->can_frames().size(), std::size_t{5});
    for (const auto& f : outcome.scenario.timeline_record->can_frames())
    {
        CHECK(f.at < SimTime{50ms});
    }
}

TEST_CASE(what_is_settled_before_the_participants_end_is_in_the_findings_of_the_end)
{
    // What the launcher knows when the simulation is over, with Engine and Brake still running...
    std::vector<RunOutcome> middles;
    const auto running = [](RunOutcome o) {
        o.participants = {participant("Engine", 5), participant("Brake", 7), participant("Tool", 9, false)};
        return o;
    };
    RunOutcome o = passed_run();
    middles.push_back(running(o));
    o.end.simulation = SimulationEnd::Aborted;
    o.end.failed_participant = "Engine";
    o.end.failure_reason = "left the simulation (state Error): it failed or lost its connection; see its log for the cause";
    middles.push_back(running(o));
    o.end.failure_reason.clear();
    middles.push_back(running(o));
    o = passed_run();
    o.end.simulation = SimulationEnd::Aborted;
    o.end.timed_out = true;
    o.end.timeout_ms = 500;
    middles.push_back(running(o));
    o = passed_run();
    o.end.simulation = SimulationEnd::Interrupted;
    o.end.interrupted_by = "SIGINT";
    middles.push_back(running(o));
    o = passed_run();
    o.end.simulation = SimulationEnd::Ended;
    o.end.controller_state = "Error";
    middles.push_back(running(o));
    o = passed_run();
    o.end.simulation = SimulationEnd::NotStarted;
    o.start.timed_out = true;
    middles.push_back(running(o));
    middles.back().participants[1].missing_at_start = true;
    o.start.timed_out = false;
    o.end.failed_participant = "Engine";
    middles.push_back(running(o));
    middles.back().participants[0] = exited(participant("Engine", 5), 3);
    middles.back().participants[0].ending = Ending::ExitedBeforeStart;
    o.end.failed_participant.clear();
    o.start.error = "the controller said no";
    middles.push_back(running(o));
    // ... and every way each of them may end after that.
    const auto ends = [](const ParticipantRun& p) {
        std::vector<ParticipantRun> out;
        if (p.exit)
        {
            return std::vector<ParticipantRun>{p}; // it had ended
        }
        for (const int code : {0, 1})
        {
            out.push_back(exited(p, code));
            ParticipantRun stopped = exited(p, code);
            stopped.ending = Ending::Stopped;
            out.push_back(stopped);
            stopped.stopped_after_end = true;
            out.push_back(stopped);
        }
        ParticipantRun killed = p;
        killed.ending = Ending::Killed;
        out.push_back(killed);
        killed.stopped_after_end = true;
        killed.left_processes = true;
        out.push_back(killed);
        killed.stop_request_failed = true;
        out.push_back(killed);
        return out;
    };
    std::size_t compared = 0;
    for (const RunOutcome& middle : middles)
    {
        const std::vector<Finding> settled = vehicle_sil::runner::detail::settled_findings(middle);
        for (const ParticipantRun& engine : ends(middle.participants[0]))
        {
            for (const ParticipantRun& brake : ends(middle.participants[1]))
            {
                for (const ParticipantRun& tool : ends(middle.participants[2]))
                {
                    for (const bool lateInterrupt : {false, true})
                    {
                        RunOutcome end = middle;
                        end.participants = {engine, brake, tool};
                        if (lateInterrupt && end.end.interrupted_by.empty())
                        {
                            end.end.interrupted_by = "SIGINT";
                            end.end.interrupted_while_ending = true;
                        }
                        const std::vector<Finding> final = assess_run(end);
                        for (const Finding& f : settled)
                        {
                            if (std::find(final.begin(), final.end(), f) == final.end())
                            {
                                throw vehicle_sil::unit::Failure("a settled finding is not in the findings of the end:\n" +
                                                                 lines({f}) + "--- the end ---\n" + lines(final));
                            }
                            ++compared;
                        }
                    }
                }
            }
        }
    }
    CHECK(compared > 1000);

    // Left out: only the participant that failed while its process still runs. Its finding names
    // how the process ended, so it is written when that is known.
    check_text(lines(vehicle_sil::runner::detail::settled_findings(middles[1])), "");
    CHECK(lines(assess_run(middles[1])).find("participant-failed") != std::string::npos);
    RunOutcome ended = middles[1];
    ended.participants[0] = exited(participant("Engine", 5), 7);
    check_text(lines(vehicle_sil::runner::detail::settled_findings(ended)), lines(assess_run(ended)));
    CHECK(lines(vehicle_sil::runner::detail::settled_findings(ended)).find("its process exited with code 7") != std::string::npos);
    // Everything else is written at once.
    check_text(lines(vehicle_sil::runner::detail::settled_findings(middles[3])), lines(assess_run(middles[3])));
    check_text(lines(vehicle_sil::runner::detail::settled_findings(middles[4])), lines(assess_run(middles[4])));
    check_text(lines(vehicle_sil::runner::detail::settled_findings(middles[6])), lines(assess_run(middles[6])));
}

TEST_CASE(a_participant_that_does_not_end_after_the_simulation_is_an_error)
{
    RunOutcome o = passed_run();
    o.end.stop_timeout_ms = 300;
    ParticipantRun stuck = participant("Stuck", 5);
    stuck.stopped_after_end = true;
    stuck.ending = Ending::Stopped;
    stuck.exit = ExitStatus{9, std::nullopt};
    ParticipantRun deaf = participant("Deaf", 7);
    deaf.stopped_after_end = true;
    deaf.ending = Ending::Killed;
    ParticipantRun alone = participant("Alone", 9);
    alone.stopped_after_end = true;
    alone.stop_request_failed = true;
    alone.ending = Ending::Killed;
    // An optional participant that was stopped: the normal way it ends.
    ParticipantRun logger = participant("Logger", 11, false);
    logger.ending = Ending::Stopped;
    logger.exit = ExitStatus{0, std::nullopt};
    o.participants = {stuck, deaf, alone, logger};
    check_text(lines(assess_run(o)),
               "E 5 did-not-end: participant 'Stuck': it was still running 300 ms (stop_timeout_ms) after the simulation "
               "ended: the launcher asked it to stop (" + kStop + "), and its process exited with code 9; a participant "
               "should end when the simulation ends (the lines [Stuck] above show what it wrote)\n"
               "E 7 did-not-end: participant 'Deaf': it was still running 300 ms (stop_timeout_ms) after the simulation "
               "ended: the launcher asked it to stop (" + kStop + "), and as it did not end within 300 ms either, ended "
               "it with the processes it started; a participant should end when the simulation ends (the lines [Deaf] "
               "above show what it wrote)\n"
               "E 9 did-not-end: participant 'Alone': it was still running 300 ms (stop_timeout_ms) after the simulation "
               "ended: the launcher could not ask it to stop (no console to send " + kStop + " through) and ended it "
               "with the processes it started; a participant should end when the simulation ends (the lines [Alone] above "
               "show what it wrote)\n");
    // When the simulation never ran, stopping is not the participant's fault.
    o.end.simulation = SimulationEnd::NotStarted;
    o.start.error = "it did not start";
    check_text(lines(assess_run(o)), "E 0 simulation-start: the simulation did not start: it did not start\n");
}

TEST_CASE(processes_left_behind_and_a_participant_that_cannot_start)
{
    RunOutcome o = passed_run();
    o.participants[0].left_processes = true;
    ParticipantRun missing = participant("Tool", 9, false);
    missing.start_error = "cannot start /x/tool: No such file or directory";
    o.participants.push_back(missing);
    ParticipantRun required = participant("Ecu", 11);
    required.start_error = "cannot start /x/ecu: Permission denied";
    o.participants.push_back(required);
    check_text(lines(assess_run(o)),
               "E 11 start: participant 'Ecu': cannot start /x/ecu: Permission denied: check the command in the "
               "configuration file\n"
               "W 5 left-processes: participant 'Engine': processes it started were still running after it had ended: the "
               "launcher ended them; end them in the participant before it exits\n"
               "W 9 start: participant 'Tool': cannot start /x/tool: No such file or directory: check the command in the "
               "configuration file\n");
}

TEST_CASE(a_connection_of_the_launcher_that_did_not_close_is_a_warning_beside_the_result)
{
    RunOutcome o = passed_run();
    o.close.not_closed_ms = 8000;
    check_text(lines(assess_run(o)),
               "W 0 connection-not-closed: the launcher's own connection to the simulation (SIL Kit) had not closed 8000 "
               "ms after the participants had ended: the launcher ended without closing it. The result is complete. This "
               "is not expected of any configuration: it is a defect of the launcher or of SIL Kit. Report it with this "
               "result, the launcher's output and what the participants were doing (was one stopped in a debugger?)\n");
    // One more interrupt ended the wait: the launcher did as it was asked, and that is no finding.
    o.close.interrupted = true;
    check_text(lines(assess_run(o)), "");
}

TEST_CASE(a_close_that_ends_in_time_is_waited_for_and_joined)
{
    std::atomic<bool> ran{false};
    const auto left = vehicle_sil::runner::detail::close_within([&ran] { ran = true; }, 10s, 1ms, [] { return false; });
    CHECK(!left);
    CHECK(ran.load()); // joined: it has run when close_within() returns
}

TEST_CASE(a_close_that_does_not_end_is_left_at_the_limit_and_may_end_later)
{
    struct Latch
    {
        std::mutex mutex;
        std::condition_variable changed;
        bool open = false;
        bool ended = false;
    };
    const auto latch = std::make_shared<Latch>();
    const auto close = [latch] {
        std::unique_lock lock(latch->mutex);
        latch->changed.wait(lock, [&latch] { return latch->open; });
        latch->ended = true;
        latch->changed.notify_all();
    };
    const auto began = std::chrono::steady_clock::now();
    const auto left = vehicle_sil::runner::detail::close_within(close, 100ms, 5ms, [] { return false; });
    const auto took = std::chrono::steady_clock::now() - began;
    CHECK(left.has_value());
    CHECK(left && !left->interrupted);
    CHECK(left && left->waited >= 100ms);
    CHECK(took >= 100ms);
    // The thread that was left ends its close when it can, on its own.
    std::unique_lock lock(latch->mutex);
    latch->open = true;
    latch->changed.notify_all();
    CHECK(latch->changed.wait_for(lock, vehicle_sil::test::scaled_timeout(30s), [&latch] { return latch->ended; }));
}

TEST_CASE(a_throwing_close_predicate_does_not_destroy_a_joinable_thread)
{
    const auto open = std::make_shared<std::promise<void>>();
    const auto opened = open->get_future().share();
    auto done = std::make_shared<std::promise<void>>();
    bool caught = false;
    try
    {
        static_cast<void>(vehicle_sil::runner::detail::close_within(
            [opened, done] { opened.wait(); done->set_value(); }, 60s, 2ms,
            []() -> bool { throw std::runtime_error("close predicate"); }));
    }
    catch (const std::runtime_error& e)
    {
        caught = std::string_view(e.what()) == "close predicate";
    }
    open->set_value();
    CHECK(caught);
    CHECK(done->get_future().wait_for(vehicle_sil::test::scaled_timeout(10s)) == std::future_status::ready);
}

TEST_CASE(a_close_that_does_not_end_is_left_before_the_limit_when_interrupted)
{
    const auto open = std::make_shared<std::promise<void>>();
    const std::shared_future<void> opened = open->get_future().share();
    std::atomic<int> asked{0};
    const auto began = std::chrono::steady_clock::now();
    const auto left = vehicle_sil::runner::detail::close_within([opened] { opened.wait(); }, 60s, 2ms, [&asked] { return ++asked > 3; });
    const auto took = std::chrono::steady_clock::now() - began;
    open->set_value();
    CHECK(left.has_value());
    CHECK(left && left->interrupted);
    CHECK(left && left->waited < 30s);
    CHECK(took < 30s);
}

namespace {

/// What the parts of a connection note as they go (ConnectionOf with parts that do nothing else),
/// and the latch that the transport's end waits for, as SIL Kit's may wait for a connection.
struct Going
{
    std::mutex mutex;
    std::condition_variable changed;
    bool open = true; ///< false: the transport does not go until it is set
    std::vector<std::string> order;
    bool hub_was_there = false; ///< when the transport went

    void note(const std::string& part)
    {
        {
            const std::lock_guard lock(mutex);
            order.push_back(part);
        }
        changed.notify_all();
    }
    [[nodiscard]] std::vector<std::string> noted()
    {
        const std::lock_guard lock(mutex);
        return order;
    }
};

struct NotedHub
{
    explicit NotedHub(std::shared_ptr<Going> g) : going(std::move(g)) {}
    ~NotedHub() { going->note("hub"); }
    std::shared_ptr<Going> going;
};

struct NotedRegistry
{
    explicit NotedRegistry(std::shared_ptr<Going> g) : going(std::move(g)) {}
    ~NotedRegistry() { going->note("registry"); }
    std::shared_ptr<Going> going;
};

struct NotedController
{
    explicit NotedController(std::shared_ptr<Going> g) : going(std::move(g)) {}
    ~NotedController() { going->note("controller"); }
    std::shared_ptr<Going> going;
};

/// As the hub's transport: it does not hold the hub, and tells it at its end that the links are over.
struct NotedTransport
{
    NotedTransport(std::shared_ptr<Going> g, std::weak_ptr<NotedHub> h) : going(std::move(g)), hub(std::move(h)) {}
    ~NotedTransport()
    {
        {
            std::unique_lock lock(going->mutex);
            going->changed.wait(lock, [this] { return going->open; });
            going->hub_was_there = !hub.expired();
        }
        going->note("transport");
    }
    std::shared_ptr<Going> going;
    std::weak_ptr<NotedHub> hub;
};

using NotedConnection = vehicle_sil::runner::detail::ConnectionOf<NotedHub, NotedRegistry, NotedController, NotedTransport>;

/// A connection with all its parts, made in the run's order. `hub`: the maker's own hold of the hub.
std::shared_ptr<NotedConnection> noted_connection(const std::shared_ptr<Going>& going, const std::shared_ptr<NotedHub>& hub)
{
    auto connection = std::make_shared<NotedConnection>(hub);
    connection->registry = std::make_unique<NotedRegistry>(going);
    connection->controller = std::make_unique<NotedController>(going);
    connection->transport = std::make_unique<NotedTransport>(going, hub);
    return connection;
}

} // namespace

TEST_CASE(a_connection_closes_its_transport_then_its_controller_then_its_registry_and_keeps_the_hub_for_its_holders)
{
    const auto going = std::make_shared<Going>();
    auto hub = std::make_shared<NotedHub>(going);
    const auto left =
        vehicle_sil::runner::detail::close_connection_within(noted_connection(going, hub), 60s, 1ms, [] { return false; });
    CHECK(!left);
    // Closed and joined: the three have gone in the order, and the hub is still the holder's.
    CHECK(going->noted() == (std::vector<std::string>{"transport", "controller", "registry"}));
    CHECK(going->hub_was_there);
    hub.reset();
    CHECK(going->noted() == (std::vector<std::string>{"transport", "controller", "registry", "hub"}));
}

TEST_CASE(a_connection_that_was_not_handed_to_a_close_goes_in_the_same_order_with_its_last_holder)
{
    // A run that leaves before its end (a setup that failed): the connection goes where it was made.
    const auto going = std::make_shared<Going>();
    auto connection = noted_connection(going, std::make_shared<NotedHub>(going));
    CHECK(going->noted().empty());
    connection.reset();
    CHECK(going->noted() == (std::vector<std::string>{"transport", "controller", "registry", "hub"}));
    CHECK(going->hub_was_there);
}

TEST_CASE(a_connection_is_closed_once_whoever_closes_it)
{
    const auto going = std::make_shared<Going>();
    auto connection = noted_connection(going, std::make_shared<NotedHub>(going));
    connection->close();
    connection->close();
    CHECK(going->noted() == (std::vector<std::string>{"transport", "controller", "registry"}));
    connection.reset();
    CHECK(going->noted() == (std::vector<std::string>{"transport", "controller", "registry", "hub"}));
}

TEST_CASE(a_connection_whose_close_was_left_keeps_itself_and_the_hub_until_the_close_has_ended)
{
    const auto going = std::make_shared<Going>();
    going->open = false;
    std::weak_ptr<NotedHub> hub;
    std::weak_ptr<NotedConnection> watched;
    std::optional<vehicle_sil::runner::detail::CloseLeft> left;
    {
        // The run's holds: the hub's and the connection's. Both are given up here, as by a caller
        // that destroys the run although its close was left.
        auto held = std::make_shared<NotedHub>(going);
        hub = held;
        auto connection = noted_connection(going, held);
        watched = connection;
        left = vehicle_sil::runner::detail::close_connection_within(std::move(connection), 100ms, 5ms, [] { return false; });
        CHECK(connection == nullptr); // NOLINT(bugprone-use-after-move): the hold was given away
    }
    CHECK(left.has_value());
    CHECK(left && !left->interrupted);
    // The closing thread stands in the transport's end: nothing has gone, and nothing can be
    // taken from under it.
    CHECK(going->noted().empty());
    CHECK(!watched.expired());
    CHECK(!hub.expired());
    // It ends when it can, in the order, the hub last and after the transport has told it.
    std::unique_lock lock(going->mutex);
    going->open = true;
    going->changed.notify_all();
    CHECK(going->changed.wait_for(lock, vehicle_sil::test::scaled_timeout(30s), [&going] { return going->order.size() == 4; }));
    CHECK(going->order == (std::vector<std::string>{"transport", "controller", "registry", "hub"}));
    CHECK(going->hub_was_there);
    CHECK(hub.expired());
}

TEST_CASE(close_connection_within_runs_opt_in_before_close_before_transport_destruction)
{
    const auto going = std::make_shared<Going>();
    auto hub = std::make_shared<NotedHub>(going);
    struct Slot
    {
        std::mutex mutex;
        bool saw_transport_alive = false;
        std::optional<std::uint64_t> messages;
    };
    const auto slot = std::make_shared<Slot>();
    const auto left = vehicle_sil::runner::detail::close_connection_within(
        noted_connection(going, hub), 60s, 1ms, [] { return false; }, 0ms,
        [slot, going](const NotedConnection& c) {
            const bool alive = c.transport != nullptr && going->noted().empty();
            const std::lock_guard lock(slot->mutex);
            slot->saw_transport_alive = alive;
            slot->messages = 42;
        });
    CHECK(!left);
    {
        const std::lock_guard lock(slot->mutex);
        CHECK(slot->saw_transport_alive);
        CHECK(slot->messages == std::optional<std::uint64_t>{42});
    }
    CHECK(going->noted() == (std::vector<std::string>{"transport", "controller", "registry"}));
}

TEST_CASE(close_connection_within_bounds_stalled_before_close_without_race_or_false_zero)
{
    const auto going = std::make_shared<Going>();
    auto hub = std::make_shared<NotedHub>(going);
    struct Shared
    {
        std::mutex mutex;
        std::condition_variable cv;
        bool release = false;
        std::optional<std::uint64_t> messages;
    };
    const auto shared = std::make_shared<Shared>();
    std::optional<vehicle_sil::runner::detail::CloseLeft> left;
    {
        auto connection = noted_connection(going, hub);
        left = vehicle_sil::runner::detail::close_connection_within(
            std::move(connection), 80ms, 5ms, [] { return false; }, 0ms,
            [shared](const NotedConnection& c) {
                std::unique_lock lock(shared->mutex);
                shared->cv.wait(lock, [&shared] { return shared->release; });
                if (c.transport != nullptr)
                {
                    shared->messages = 99;
                }
            });
    }
    // Bounded by limit: returned promptly and slot has no value (never false 0).
    CHECK(left.has_value());
    CHECK(left && !left->interrupted);
    {
        const std::lock_guard lock(shared->mutex);
        CHECK(!shared->messages.has_value());
        shared->release = true;
    }
    shared->cv.notify_all();
    // Wait for the detached closing thread to complete cleanly before returning (TSan verifies zero races).
    std::unique_lock lock(going->mutex);
    CHECK(going->changed.wait_for(lock, vehicle_sil::test::scaled_timeout(30s), [&going] { return going->order.size() == 3; }));
    CHECK(going->order == (std::vector<std::string>{"transport", "controller", "registry"}));
}

TEST_CASE(plan_run_keeps_control_metrics_collection_opt_in_by_default)
{
    vehicle_sil::config::CheckReport check;
    check.config.emplace();
    vehicle_sil::runner::RunChoices defaults;
    CHECK(!defaults.collect_control_metrics);
    const vehicle_sil::runner::RunPlan default_plan = vehicle_sil::runner::plan_run(check, nullptr, {}, defaults);
    CHECK(!default_plan.collect_control_metrics);

    vehicle_sil::runner::RunChoices opted_in;
    opted_in.collect_control_metrics = true;
    const vehicle_sil::runner::RunPlan opted_in_plan = vehicle_sil::runner::plan_run(check, nullptr, {}, opted_in);
    CHECK(opted_in_plan.collect_control_metrics);
}

namespace {

/// The hub's transport of a connection made of the real parts, whose end waits for a latch
/// first: a close that does not end for as long as the test wants.
struct HeldTransport
{
    struct Latch
    {
        std::mutex mutex;
        std::condition_variable changed;
        bool open = false;
    };

    HeldTransport(std::shared_ptr<Latch> l, control::Hub& hub, ParticipantRuntime& runtime) :
      latch(std::move(l)), transport(hub, runtime)
    {
    }
    ~HeldTransport()
    {
        // The real transport goes after this body, when the latch is open.
        std::unique_lock lock(latch->mutex);
        latch->changed.wait(lock, [this] { return latch->open; });
    }

    std::shared_ptr<Latch> latch;
    control_silkit::HubTransport transport;
};

using HeldConnection =
    vehicle_sil::runner::detail::ConnectionOf<control::Hub, vehicle_sil::unit::InProcessRegistry, SimulationController, HeldTransport>;

/// What a run has beside its connection, and the connection's parts are given pointers to (as
/// the Runner of run.cpp): what the start window's function names, and the hub's tap.
struct RunParts
{
    explicit RunParts(std::shared_ptr<control::Hub> h) : hub(std::move(h)) {}
    std::shared_ptr<control::Hub> hub;
    vehicle_sil::runner::detail::RunSamples samples{{}, {}};
    int windows = 0; ///< the start window's thread; read once start() has returned
};

} // namespace

TEST_CASE(what_a_run_has_beside_its_connection_can_be_destroyed_while_a_close_that_was_left_still_goes_on)
{
    // The real hub, registry, controller and transport, a simulation that started (the start
    // window's function ran) and ended, and a close that stands in the transport's end beyond its
    // limit. The run's own parts are destroyed then, as run_file() destroys its Runner; the
    // closing thread ends later and must not have used them (under AddressSanitizer and
    // ThreadSanitizer this is the test; the count of the window's calls says it everywhere).
    const auto latch = std::make_shared<HeldTransport::Latch>();
    const auto window_calls = std::make_shared<std::atomic<int>>(0);
    // Where the hub was destroyed, told once it has gone.
    // Held by the deleter too, so a left closing thread that ends after this test gave up waiting
    // still writes into a live promise.
    const auto hub_gone = std::make_shared<std::promise<std::thread::id>>();
    std::future<std::thread::id> hub_went = hub_gone->get_future();
    std::weak_ptr<HeldConnection> watched;
    std::optional<vehicle_sil::runner::detail::CloseLeft> left;
    {
        auto parts = std::make_unique<RunParts>(std::shared_ptr<control::Hub>(new control::Hub, [hub_gone](control::Hub* hub) {
            delete hub;
            hub_gone->set_value(std::this_thread::get_id());
        }));
        auto connection = std::make_shared<HeldConnection>(parts->hub);
        watched = connection;
        connection->registry = std::make_unique<vehicle_sil::unit::InProcessRegistry>();
        SimulationControllerOptions options;
        options.registry_uri = connection->registry->uri;
        options.required_participants = {"Ecu"};
        options.stop_at = 10ms;
        connection->controller = std::make_unique<SimulationController>(options);
        connection->transport = std::make_unique<HeldTransport>(latch, *connection->hub, connection->controller->runtime());
        connection->controller->set_start_window([run = parts.get(), window_calls](const StartWindow&) {
            ++run->windows;
            ++*window_calls;
        });
        parts->samples.tap(*parts->hub, 1ms, [c = connection->controller.get()] { return c->runtime().now(); });
        {
            // The run's one participant, which ends before the close as a run's participants do.
            ParticipantRuntime ecu(vehicle_sil::unit::coordinated_options("Ecu", connection->registry->uri, VirtualTimeOptions{1ms}));
            ecu.set_step_handler([](SimTime, SimDuration) {});
            std::thread start_ecu([&ecu] { ecu.start(60s); });
            connection->controller->start(60s);
            start_ecu.join();
            CHECK_EQ(parts->windows, 1);
            CHECK(connection->controller->wait_until_finished(vehicle_sil::test::scaled_timeout(30s)).has_value());
            ecu.stop("done");
        }
        parts->samples.untap();
        left = vehicle_sil::runner::detail::close_connection_within(std::move(connection), 100ms, 5ms, [] { return false; });
        // Here the run's parts go: the tap's owner, what the window's function names, and the
        // run's hold of the hub.
    }
    CHECK(left.has_value());
    CHECK(!watched.expired());
    CHECK(hub_went.wait_for(0s) == std::future_status::timeout); // the connection keeps the hub
    {
        const std::lock_guard lock(latch->mutex);
        latch->open = true;
    }
    latch->changed.notify_all();
    // The closing thread destroys the transport, the controller and the registry, and then the
    // hub, as its last holder.
    const bool ended = hub_went.wait_for(vehicle_sil::test::scaled_timeout(60s)) == std::future_status::ready;
    CHECK(ended);
    if (ended)
    {
        CHECK(hub_went.get() != std::this_thread::get_id());
    }
    CHECK(watched.expired());
    CHECK_EQ(window_calls->load(), 1); // not called again by the controller's end
}

namespace {

/// A check of `config` in which each participant described itself with the step of the same place
/// in `steps_us` (microseconds; 0: an ECU in real time, without a step; -1: not described).
vehicle_sil::config::CheckReport described(const vehicle_sil::config::SimulationConfig& config, const std::vector<std::int64_t>& steps_us)
{
    vehicle_sil::config::CheckReport check;
    check.config = config;
    for (std::size_t i = 0; i < config.participants.size(); ++i)
    {
        vehicle_sil::config::ParticipantResult r;
        if (!config.participants[i].enabled)
        {
            r.status = vehicle_sil::config::ParticipantStatus::Disabled;
        }
        else if (steps_us[i] < 0)
        {
            r.status = vehicle_sil::config::ParticipantStatus::NotChecked;
        }
        else
        {
            r.status = vehicle_sil::config::ParticipantStatus::Described;
            r.ecu.emplace();
            r.ecu->description.name = config.participants[i].name;
            if (steps_us[i] > 0)
            {
                r.ecu->description.step = std::chrono::microseconds(steps_us[i]);
            }
        }
        check.participants.push_back(std::move(r));
    }
    return check;
}

vehicle_sil::config::SimulationConfig config_of(std::size_t participants, std::optional<std::int64_t> time_step_ms = std::nullopt)
{
    vehicle_sil::config::SimulationConfig config;
    config.time_step_ms = time_step_ms;
    for (std::size_t i = 0; i < participants; ++i)
    {
        vehicle_sil::config::ParticipantConfig p;
        p.name = "Ecu" + std::to_string(i);
        config.participants.push_back(p);
    }
    return config;
}

struct Plan
{
    std::int64_t step_ms;
    std::optional<std::int64_t> ecu_step_us;
    std::optional<std::int64_t> delay_us;
    std::int64_t fine_ms;
    friend bool operator==(const Plan&, const Plan&) = default;
};

Plan plan(const vehicle_sil::config::SimulationConfig& config, const std::vector<std::int64_t>& steps_us, std::optional<std::int64_t> stop_at_ms = std::nullopt)
{
    const RunTiming t = vehicle_sil::config::detail::plan_time_step(config, described(config, steps_us), stop_at_ms);
    CHECK(t.time_step_written == config.time_step_ms.has_value());
    const auto us = [](const std::optional<std::int64_t>& ns) { return ns ? std::optional<std::int64_t>(*ns / 1000) : std::nullopt; };
    return Plan{t.time_step_ms, us(t.ecu_step_ns), us(t.step_delay_ns), t.fine_step_ms};
}

} // namespace

TEST_CASE(the_controller_steps_as_finely_as_the_ecus_and_stop_time_need)
{
    // With a speed: the greatest common divisor of 10 ms and the ECUs' steps, so that every ECU
    // step starts at a controller step.
    CHECK(plan(config_of(2), {1000, 10000}) == (Plan{1, 1000, 0, 1}));
    CHECK(plan(config_of(2), {5000, 10000}) == (Plan{5, 5000, 0, 5}));
    CHECK(plan(config_of(2), {10000, 20000}) == (Plan{10, 10000, 0, 10}));
    // Not the smallest step: 4 and 6 ms meet only every 2 ms.
    CHECK(plan(config_of(2), {4000, 6000}) == (Plan{2, 4000, 0, 2}));
    // Larger steps than 10 ms do not make it coarser (pausing and stepping stay as fine).
    CHECK(plan(config_of(2), {20000, 100000}) == (Plan{10, 20000, 0, 10}));
    // And it divides stop_at_ms.
    CHECK(plan(config_of(2), {5000, 10000}, 1003) == (Plan{1, 5000, 0, 1}));
    CHECK(plan(config_of(1), {10000}, 1005) == (Plan{5, 10000, 0, 5}));
    CHECK(plan(config_of(1), {5000}, 1001) == (Plan{1, 5000, 0, 1}));
    // An ECU in real time has no step and does not count; no ECU with a step: 10 ms.
    CHECK(plan(config_of(2), {0, 5000}) == (Plan{5, 5000, 0, 5}));
    CHECK(plan(config_of(1), {0}) == (Plan{10, std::nullopt, 0, 10}));
    // A participant that does not describe itself (describe: false): 1 ms, to be safe, and what
    // the ECUs' steps are is not known.
    CHECK(plan(config_of(2), {-1, 10000}) == (Plan{1, std::nullopt, std::nullopt, 1}));
    // A disabled participant does not count, described or not.
    vehicle_sil::config::SimulationConfig disabled = config_of(2);
    disabled.participants[0].enabled = false;
    CHECK(plan(disabled, {-1, 10000}) == (Plan{10, 10000, 0, 10}));
    // A step that is no whole number of milliseconds: 1 ms, and what is left is told.
    CHECK(plan(config_of(1), {2500}) == (Plan{1, 2500, 500, 1}));
    // time_step_ms as written stays, with a speed too: 10 ms over 1 ms steps runs them up to 9 ms
    // late, 10 ms over 15 ms steps up to 5 ms (15 ms waits for 20 ms), 20 ms over 10 ms steps 10 ms.
    CHECK(plan(config_of(1, 10), {15000}) == (Plan{10, 15000, 5000, 5}));
    CHECK(plan(config_of(1, 20), {10000}) == (Plan{20, 10000, 10000, 10}));
    CHECK(plan(config_of(1, 2), {10000}) == (Plan{2, 10000, 0, 10}));
}

TEST_CASE(the_participants_in_real_time_are_the_described_ecus_and_test_participants_without_a_step)
{
    vehicle_sil::config::SimulationConfig config = config_of(7);
    config.participants[1].role = vehicle_sil::config::ParticipantRole::Test;
    config.participants[3].role = vehicle_sil::config::ParticipantRole::Bridge; // a bridge locks the time: not one of them
    config.participants[4].enabled = false;
    config.participants[5].role = vehicle_sil::config::ParticipantRole::Bridge; // as is a bridge of --connect (with_bridges())
    // Ecu0 and Ecu1 (a test participant) describe no step; Ecu2 has one; Ecu6 is not described.
    const std::vector<std::string> peers =
        vehicle_sil::config::detail::real_time_peers(config, described(config, {0, 0, 10'000, 0, 0, 0, -1}));
    CHECK((peers == std::vector<std::string>{"Ecu0", "Ecu1"}));
    CHECK(vehicle_sil::config::detail::real_time_peers(config, described(config, {10'000, 5'000, 10'000, 0, 0, 0, -1})).empty());
    // A check that has fewer results than the file has participants (it stopped early): no reach beyond.
    vehicle_sil::config::CheckReport cut = described(config, {0, 0, 0, 0, 0, 0, 0});
    cut.participants.resize(1);
    CHECK((vehicle_sil::config::detail::real_time_peers(config, cut) == std::vector<std::string>{"Ecu0"}));
}

TEST_CASE(what_ends_just_as_an_interrupt_comes_has_ended)
{
    using vehicle_sil::runner::detail::wait_for;
    using vehicle_sil::runner::detail::Waited;
    using namespace std::chrono_literals;
    // The window: the launcher looks (not done), then the awaited thing happens and an interrupt
    // comes, then the launcher looks at the interrupts. Without a second look the wait would be
    // "interrupted" although what it waited for has happened (a participant that ended by itself
    // would be told as stopped by the launcher instead of waited for).
    int looks = 0;
    bool interrupt = false;
    CHECK(wait_for(10s, 1ms, [&] {
              interrupt = true; // comes right after the first look ...
              return ++looks > 1; // ... as does the end
          },
          [&] { return interrupt; }) == Waited::Done);
    CHECK_EQ(looks, 2);
    // Not done when the interrupt comes: interrupted, at once.
    looks = 0;
    CHECK(wait_for(10s, 1ms, [&] { ++looks; return false; }, [] { return true; }) == Waited::Interrupted);
    CHECK_EQ(looks, 2);
    // Done at the first look: the interrupts are not looked at. Never done: the timeout.
    CHECK(wait_for(10s, 1ms, [] { return true; }, [] { return true; }) == Waited::Done);
    CHECK(wait_for(20ms, 1ms, [] { return false; }, [] { return false; }) == Waited::TimedOut);
    // Done later.
    looks = 0;
    CHECK(wait_for(10s, 1ms, [&] { return ++looks > 3; }, [] { return false; }) == Waited::Done);
}

TEST_CASE(the_participants_reach_a_registry_on_every_address_at_the_loopback_address)
{
    CHECK(vehicle_sil::runner::detail::uri_for_participants("silkit://0.0.0.0:8500") == "silkit://127.0.0.1:8500");
    CHECK(vehicle_sil::runner::detail::uri_for_participants("silkit://[::]:8500") == "silkit://[::1]:8500");
    CHECK(vehicle_sil::runner::detail::uri_for_participants("silkit://192.168.1.2:8500") == "silkit://192.168.1.2:8500");
    CHECK(vehicle_sil::runner::detail::uri_for_participants("silkit://127.0.0.1:41234") == "silkit://127.0.0.1:41234");
}

TEST_CASE(the_time_event_at_the_start_says_paused_only_if_it_stands_still_at_0)
{
    using vehicle_sil::runner::detail::noted_standing;
    using vehicle_sil::runner::detail::TimeNote;
    using namespace std::chrono_literals;
    const SimTime zero{};
    const auto state = [](SimTime now, bool paused, std::optional<SimTime> target) {
        TimeState s;
        s.now = now;
        s.paused = paused;
        s.pause_target = target;
        return s;
    };
    // The event at the start is the one of time 0. A step from the hold before the first step,
    // as fast as possible, may stand still at its end before the launcher looks: that is not
    // standing still at 0, and the next look says where it stands.
    CHECK(!noted_standing(state(zero + 100ms, true, std::nullopt), TimeNote::Start));
    CHECK(noted_standing(state(zero + 100ms, true, std::nullopt), TimeNote::Poll));
    CHECK(!noted_standing(state(zero + 100ms, false, zero + 100ms), TimeNote::Start));
    CHECK(!noted_standing(state(zero + 10ms, false, zero), TimeNote::Start));
    // Standing still at 0 (--start-paused), or about to (the pause at 0 that the gate has not
    // taken yet).
    CHECK(noted_standing(state(zero, true, std::nullopt), TimeNote::Start));
    CHECK(noted_standing(state(zero, false, zero), TimeNote::Start));
    // On its way to a later time, or just running.
    CHECK(!noted_standing(state(zero, false, zero + 100ms), TimeNote::Start));
    CHECK(!noted_standing(state(zero, false, std::nullopt), TimeNote::Start));
    CHECK(!noted_standing(state(zero + 50ms, false, zero + 100ms), TimeNote::Poll));
    // At the target, standing still with the next step; not once the simulation is over.
    CHECK(noted_standing(state(zero + 100ms, false, zero + 100ms), TimeNote::Poll));
    CHECK(!noted_standing(state(zero + 100ms, false, zero + 100ms), TimeNote::Last));
    // An ended simulation stands still nowhere, whatever its gate says (one aborted while it stood
    // still: the gate keeps paused until the abort has gone round, at 0 or later).
    CHECK(!noted_standing(state(zero + 100ms, true, std::nullopt), TimeNote::Last));
    CHECK(!noted_standing(state(zero, true, std::nullopt), TimeNote::Last));
    CHECK(!noted_standing(state(zero, true, zero), TimeNote::Last));
}

TEST_CASE(a_simulation_that_stands_still_is_told_of_at_10_s_60_s_and_10_min)
{
    using vehicle_sil::runner::detail::StandStill;
    using Clock = std::chrono::steady_clock;
    const Clock::time_point t0{};
    const std::string why = " ms, not paused): a participant may have lost its network connection (on another computer), "
                            "stand still in a debugger, or hang in a step; the run waits on (a run with --timeout-ms "
                            "ends when that has passed)";
    StandStill s;
    CHECK(s.look(0, false, std::nullopt, t0).empty());
    CHECK(s.look(10, false, std::nullopt, t0 + 1s).empty()); // it moves
    CHECK(s.look(10, false, std::nullopt, t0 + 10s).empty()); // 9 s
    CHECK(s.look(10, false, std::nullopt, t0 + 11s) == "virtual time has not advanced for 10 s (at t=10" + why);
    CHECK(s.look(10, false, std::nullopt, t0 + 12s).empty()); // once
    CHECK(s.look(10, false, std::nullopt, t0 + 61s) == "virtual time has not advanced for 60 s (at t=10" + why);
    CHECK(s.look(10, false, std::nullopt, t0 + 300s).empty());
    CHECK(s.look(10, false, std::nullopt, t0 + 601s) == "virtual time has not advanced for 600 s (at t=10" + why);
    CHECK(s.look(10, false, std::nullopt, t0 + 6000s).empty()); // not again
    CHECK(s.look(20, false, std::nullopt, t0 + 6001s) == "virtual time advances again: it stood still for 6000 s at t=10 ms");
    CHECK(s.look(30, false, std::nullopt, t0 + 6002s).empty());
    // Paused: it stands still on purpose; after the pause it counts anew.
    CHECK(s.look(30, true, std::nullopt, t0 + 6100s).empty());
    CHECK(s.look(30, false, std::nullopt, t0 + 6105s).empty());
    CHECK(s.look(30, true, std::nullopt, t0 + 6200s).empty());
    CHECK(s.look(30, false, std::nullopt, t0 + 6209s).empty()); // 9 s since the pause
    CHECK(!s.look(30, false, std::nullopt, t0 + 6211s).empty());
    // Paused after a line: no "again" (it was paused, not freed).
    CHECK(s.look(30, true, std::nullopt, t0 + 6212s).empty());
    // It stops: the line that it moved, once, if it did after a line; then nothing.
    StandStill ends;
    CHECK(ends.look(10, false, std::nullopt, t0).empty());
    CHECK(!ends.look(10, false, std::nullopt, t0 + 10s).empty());
    CHECK(ends.stopping(300, t0 + 11s) == "virtual time advances again: it stood still for 11 s at t=10 ms");
    CHECK(ends.stopping(300, t0 + 12s).empty());
    CHECK(ends.look(300, false, std::nullopt, t0 + 100s).empty());
    StandStill stuck;
    CHECK(stuck.look(10, false, std::nullopt, t0).empty());
    CHECK(!stuck.look(10, false, std::nullopt, t0 + 10s).empty());
    CHECK(stuck.stopping(10, t0 + 11s).empty()); // stopped where it stood
    // Stopping before any look, and again: nothing (the first look never came).
    StandStill early;
    CHECK(early.stopping(10, t0 + 100s).empty());
    CHECK(early.stopping(20, t0 + 200s).empty());
    CHECK(early.look(30, false, std::nullopt, t0 + 300s).empty());
    // At a set speed: only the time past the next step's deadline counts.
    StandStill paced;
    CHECK(paced.look(0, false, std::chrono::nanoseconds(0), t0).empty());
    CHECK(paced.look(0, false, std::chrono::nanoseconds(0), t0 + 100s).empty()); // a slow speed: on time
    CHECK(paced.look(0, false, std::chrono::nanoseconds(9s), t0 + 109s).empty());
    CHECK(paced.look(0, false, std::chrono::nanoseconds(70s), t0 + 170s) == "virtual time has not advanced for 70 s (at t=0" + why);
}

TEST_CASE(a_participant_outside_the_file_is_named_when_it_waits_for_the_start)
{
    using vehicle_sil::runner::detail::StrangerWait;
    using State = StrangerWait::State;
    using Clock = std::chrono::steady_clock;
    const Clock::time_point t0{};
    StrangerWait w;
    // In ServicesCreated: named once it has stayed there for 2 s.
    CHECK(!w.look("hand", State::ServicesCreated, t0));
    CHECK(!w.look("hand", State::ServicesCreated, t0 + 1999ms));
    CHECK(w.look("hand", State::ServicesCreated, t0 + 2000ms));
    // An autonomous one passes it on its way to Running: not named, and it counts anew.
    CHECK(!w.look("Sender", State::ServicesCreated, t0));
    CHECK(!w.look("Sender", State::Other, t0 + 100ms));
    CHECK(!w.look("Sender", State::Other, t0 + 5000ms));
    CHECK(!w.look("Sender", State::ServicesCreated, t0 + 6000ms));
    CHECK(!w.look("Sender", State::ServicesCreated, t0 + 7999ms));
    CHECK(w.look("Sender", State::ServicesCreated, t0 + 8000ms));
    // In Error: at once.
    CHECK(w.look("Late", State::Error, t0));
    CHECK(!w.look("Other", State::Other, t0));
}

TEST_CASE(a_registry_that_cannot_listen_is_told_the_likely_cause)
{
    using vehicle_sil::runner::detail::HostAddress;
    using vehicle_sil::runner::detail::registry_listen_hint;
    const std::vector<HostAddress> here = {{"198.51.100.5", true}, {"[2001:db8::10]", false}};
    // An IPv4 address that is not this computer's, with port 0 or not, written or not.
    const std::string elsewhere = " (192.0.2.1 is not an address of this computer, and the registry listens on this computer: "
                                  "write in registry_uri one of this computer's addresses (198.51.100.5, [2001:db8::10]), "
                                  "0.0.0.0 for all of them, or 127.0.0.1 for this computer only)";
    CHECK(registry_listen_hint("silkit://192.0.2.1:0", true, false, here) == elsewhere);
    CHECK(registry_listen_hint("silkit://192.0.2.1:8500", true, false, here) == elsewhere);
    CHECK(registry_listen_hint("silkit://192.0.2.1:0", true, false, {}) ==
          " (192.0.2.1 is not an address of this computer, and the registry listens on this computer: write in registry_uri "
          "0.0.0.0 for all of this computer's addresses, or 127.0.0.1 for this computer only)");
    // This computer's, with a fixed port: another registry may have it.
    const std::string busy = " (does another registry run there? choose another port in registry_uri, or port 0 for a free one)";
    for (const std::string uri : {"silkit://127.0.0.1:8500", "silkit://0.0.0.0:8500", "silkit://198.51.100.5:8500",
                                  "silkit://[::]:8500", "silkit://localhost:8500", "silkit://[::1]:8500"})
    {
        CHECK(registry_listen_hint(uri, true, false, here) == busy);
    }
    // ... and with port 0 nothing has the port: SIL Kit's message is all there is.
    CHECK(registry_listen_hint("silkit://0.0.0.0:0", true, false, here).empty());
    CHECK(registry_listen_hint("silkit://127.0.0.1:0", true, false, here).empty());
    // A name (or an IPv6 address, which may be written in more than one way): it may be another computer's.
    CHECK(registry_listen_hint("silkit://other-pc:0", true, false, here) ==
          " (is other-pc an address of this computer, where the registry listens? If not, write in registry_uri one of this "
          "computer's addresses (198.51.100.5, [2001:db8::10]), 0.0.0.0 for all of them, or 127.0.0.1 for this computer only)");
    CHECK(registry_listen_hint("silkit://[2001:db8::99]:8500", true, false, here) ==
          " (does another registry run there, or is [2001:db8::99] not an address of this computer? Choose another port in "
          "registry_uri (port 0 for a free one), or write there one of this computer's addresses (198.51.100.5, "
          "[2001:db8::10]), 0.0.0.0 for all of them, or 127.0.0.1 for this computer only)");
    // Not written: the port of a run with a participant started by hand, or a free one (nothing to add).
    CHECK(registry_listen_hint("silkit://127.0.0.1:8500", false, true, here) ==
          " (a run with a participant you start yourself (manual) listens there if the file has no registry_uri, so that its "
          "command stays the same; does another registry run there? write another port in registry_uri, or port 0 for a free "
          "one: the command then changes from run to run)");
    CHECK(registry_listen_hint("silkit://127.0.0.1:0", false, false, here).empty());
}

TEST_CASE(other_computers_are_told_where_to_join)
{
    using vehicle_sil::runner::detail::HostAddress;
    using vehicle_sil::runner::detail::other_computers_line;
    const std::string tail = ": give it as --registry-uri to a participant started by hand on another computer (instead of "
                             "the loopback address in its command; it needs no VEHICLE_SIL_LISTEN_ON_NETWORK)";
    CHECK(other_computers_line("silkit://0.0.0.0:8500", {{"192.0.2.10", true}}) ==
          "from other computers, join at silkit://192.0.2.10:8500 (this computer's address)" + tail);
    // The first on the network of the default route (host_addresses() puts it first).
    CHECK(other_computers_line("silkit://0.0.0.0:8500", {{"192.0.2.10", true}, {"198.51.100.5", false}, {"172.17.0.1", false}}) ==
          "from other computers, join at silkit://192.0.2.10:8500, silkit://198.51.100.5:8500 or silkit://172.17.0.1:8500 "
          "(this computer's addresses; the first is on the network of its default route, usually the one the others reach)" +
              tail);
    // None or all with the default route: nothing to tell them apart.
    CHECK(other_computers_line("silkit://0.0.0.0:8500", {{"192.0.2.10", false}, {"198.51.100.5", false}}) ==
          "from other computers, join at silkit://192.0.2.10:8500 or silkit://198.51.100.5:8500 (this computer's addresses)" +
              tail);
    CHECK(other_computers_line("silkit://0.0.0.0:8500", {{"192.0.2.10", true}, {"198.51.100.5", true}}) ==
          "from other computers, join at silkit://192.0.2.10:8500 or silkit://198.51.100.5:8500 (this computer's addresses)" +
              tail);
    // [::]: IPv6 addresses; where it takes no IPv4 (Windows), the line says how to get it.
    CHECK(other_computers_line("silkit://[::]:8501", {{"[2001:db8::10]", true}}, true) ==
          "from other computers, join at silkit://[2001:db8::10]:8501 (this computer's address; it listens on IPv6 only "
          "here: for IPv4, write registry_uri: silkit://0.0.0.0:8501)" + tail);
    CHECK(other_computers_line("silkit://[::]:8501", {{"192.0.2.10", true}, {"[2001:db8::10]", true}}) ==
          "from other computers, join at silkit://192.0.2.10:8501 or silkit://[2001:db8::10]:8501 (this computer's addresses)" +
              tail);
    CHECK(other_computers_line("silkit://0.0.0.0:8500", {}) ==
          "from other computers, join at silkit://<an address of this computer>:8500 (none found here: ipconfig on "
          "Windows, ip addr elsewhere, shows them)" + tail);
    CHECK(other_computers_line("silkit://[::]:8500", {}, true) ==
          "from other computers, join at silkit://<an address of this computer>:8500 (none found here: ipconfig on "
          "Windows, ip addr elsewhere, shows them; it listens on IPv6 only here: for IPv4, write registry_uri: "
          "silkit://0.0.0.0:8500)" + tail);
    // The file has port 0: the way to IPv4 keeps port 0, not the port this run took.
    CHECK(other_computers_line("silkit://[::]:41234", {{"[2001:db8::10]", true}}, true, "0") ==
          "from other computers, join at silkit://[2001:db8::10]:41234 (this computer's address; it listens on IPv6 only "
          "here: for IPv4, write registry_uri: silkit://0.0.0.0:0)" + tail);
    // A registry on one address: that one, whatever this computer has.
    CHECK(other_computers_line("silkit://192.0.2.10:8500", {{"198.51.100.5", true}}) ==
          "from other computers, join at silkit://192.0.2.10:8500" + tail);
    // Which addresses are listed: not 0/8, loopback or link-local.
    using vehicle_sil::runner::detail::reachable_ipv4_text;
    const auto text = [](std::uint8_t a, std::uint8_t b, std::uint8_t c, std::uint8_t d) {
        const std::uint8_t bytes[] = {a, b, c, d};
        return reachable_ipv4_text(bytes);
    };
    CHECK(text(192, 0, 2, 18) == "192.0.2.18");
    CHECK(text(10, 0, 2, 255) == "10.0.2.255");
    CHECK(text(169, 253, 1, 1) == "169.253.1.1");
    CHECK(text(127, 0, 0, 1).empty());
    CHECK(text(127, 255, 0, 9).empty());
    CHECK(text(169, 254, 3, 4).empty());
    CHECK(text(0, 0, 0, 0).empty());
    using vehicle_sil::runner::detail::reachable_ipv6_text;
    const auto text6 = [](std::initializer_list<std::uint8_t> head, std::uint8_t last) {
        std::uint8_t bytes[16] = {};
        std::copy(head.begin(), head.end(), bytes);
        bytes[15] = last;
        return reachable_ipv6_text(bytes);
    };
    CHECK(text6({0x20, 0x01, 0x0d, 0xb8}, 0x10) == "[2001:db8::10]");
    CHECK(text6({0xfd, 0x12}, 1) == "[fd12::1]"); // unique local: in a LAN
    CHECK(text6({0xfe, 0xc0}, 1) == "[fec0::1]");
    CHECK(text6({}, 0).empty());                 // ::
    CHECK(text6({}, 1).empty());                 // ::1
    CHECK(text6({0xfe, 0x80}, 1).empty());       // link-local
    CHECK(text6({0xfe, 0xbf}, 1).empty());       // link-local too (fe80::/10)
    CHECK(text6({0xff, 0x02}, 1).empty());       // multicast
    CHECK(text6({0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0xff, 0xff, 192, 0, 2}, 10).empty()); // ::ffff:192.0.2.10
    // The interfaces with a default route (Linux: /proc/net/route, /proc/net/ipv6_route).
    const std::string v4 = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n"
                           "eth0\t00000000\t0100A8C0\t0003\t0\t0\t100\t00000000\t0\t0\t0\n"
                           "eth0\t0000A8C0\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0\n"
                           "docker0\t000011AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n"
                           "wg0\t00000000\t00000000\t0000\t0\t0\t0\t00000000\t0\t0\t0\n"       // not up
                           "virbr0\t00000000\t00000000\t0201\t0\t0\t0\t00000000\t0\t0\t0\n"    // unreachable
                           "tun0\t00000000\t00000000\t0001\t0\t0\t0\tFFFFFFFF\t0\t0\t0\n";     // 0.0.0.0/32
    const std::string zero = std::string(32, '0');
    const std::string v6 = zero + " 00 " + zero + " 00 fe800000000000000000000000000001 00000400 00000001 00000000 00000003 wlan0\n" +
                           zero + " 00 " + zero + " 00 " + zero + " ffffffff 00000001 00000000 00200200 lo\n" + // unreachable
                           zero + " 00 " + zero + " 00 " + zero + " 00000400 00000001 00000000 00000201 eth9\n" + // rejects
                           "fe800000000000000000000000000000 40 " + zero + " 00 " + zero + " 00000100 00000001 00000000 00000001 eth0\n";
    CHECK((vehicle_sil::runner::detail::default_route_interfaces(v4, v6) == std::vector<std::string>{"eth0", "wlan0"}));
    CHECK(vehicle_sil::runner::detail::default_route_interfaces("", "").empty());
    // The order: those with the default route first, IPv4 before IPv6, otherwise as they are.
    const auto order = vehicle_sil::runner::detail::in_order(
        {{"[2001:db8::5]", false}, {"172.17.0.1", false}, {"[2001:db8::10]", true}, {"198.51.100.5", false}, {"192.0.2.10", true}});
    std::string seen;
    for (const HostAddress& a : order)
    {
        seen += a.host + (a.default_route ? "*" : "") + " ";
    }
    if (seen != "192.0.2.10* [2001:db8::10]* 172.17.0.1 198.51.100.5 [2001:db8::5] ")
    {
        std::fprintf(stderr, "the order: %s\n", seen.c_str());
    }
    CHECK(seen == "192.0.2.10* [2001:db8::10]* 172.17.0.1 198.51.100.5 [2001:db8::5] ");
    // This computer's addresses: none loopback or link-local, those with the default route first.
    const auto here = vehicle_sil::runner::detail::host_addresses(true, true);
    bool before = true;
    for (const HostAddress& a : here)
    {
        CHECK(!a.host.empty() && a.host.rfind("127.", 0) != 0 && a.host.rfind("169.254.", 0) != 0 && a.host != "0.0.0.0");
        CHECK(a.host.front() == '[' ? a.host.back() == ']' && a.host.rfind("[fe80", 0) != 0 && a.host != "[::1]"
                                    : std::count(a.host.begin(), a.host.end(), '.') == 3);
        CHECK(before || !a.default_route);
        before = a.default_route;
    }
    for (const HostAddress& a : vehicle_sil::runner::detail::host_addresses(true, false))
    {
        CHECK(a.host.front() != '[');
    }
    for (const HostAddress& a : vehicle_sil::runner::detail::host_addresses(false, true))
    {
        CHECK(a.host.front() == '[');
    }
}

TEST_CASE(a_participants_line_is_shown_without_control_characters_and_its_log_has_a_plain_name)
{
    CHECK(vehicle_sil::runner::detail::printable("a\tb\x1b[2Jc\rd\x7f") == "a\tb?[2Jc?d?");
    CHECK(vehicle_sil::runner::detail::printable("\xC3\xBC ok") == "\xC3\xBC ok"); // UTF-8 stays
    CHECK(vehicle_sil::runner::detail::log_name("Engine_2.a-b") == "Engine_2.a-b");
    CHECK(vehicle_sil::runner::detail::log_name("ECU/1 \xC3\xBC:x") == "ECU_1____x"); // one "_" per byte
}

TEST_CASE(a_participant_that_ended_just_before_the_stop_request_ended_by_itself)
{
    // The request found it ended: its exit is recorded, and it is no "did-not-end".
    ParticipantRun run = participant("Engine", 5);
    run.stopped_after_end = true;
    CHECK(vehicle_sil::runner::detail::record_stop_request(run, false, ExitStatus{3, std::nullopt}) == vehicle_sil::runner::detail::StopRequest::HadEnded);
    CHECK(run.ending == Ending::Exited);
    CHECK(run.exit == (ExitStatus{3, std::nullopt}));
    CHECK(!run.stopped_after_end);
    RunOutcome o = passed_run();
    o.participants[0] = run;
    check_text(lines(assess_run(o)), "E 5 exit-code: participant 'Engine': its process exited with code 3; the lines "
                                     "[Engine] above show what it wrote\n");
    // Even with the flag left on, an end by itself is no "did-not-end".
    o.participants[0].stopped_after_end = true;
    check_text(lines(assess_run(o)), "E 5 exit-code: participant 'Engine': its process exited with code 3; the lines "
                                     "[Engine] above show what it wrote\n");
    // Sent, or it runs and cannot be asked.
    ParticipantRun asked = participant("Brake", 7);
    CHECK(vehicle_sil::runner::detail::record_stop_request(asked, true, std::nullopt) == vehicle_sil::runner::detail::StopRequest::Sent);
    CHECK(asked.ending == Ending::NotStarted && !asked.stop_request_failed);
    CHECK(vehicle_sil::runner::detail::record_stop_request(asked, false, std::nullopt) == vehicle_sil::runner::detail::StopRequest::CannotSend);
    CHECK(asked.stop_request_failed);
    // A status that is not there is not read (the text without it).
    ParticipantRun unknown = participant("Odd", 9);
    unknown.ending = Ending::ExitedBeforeStart;
    o.participants = {unknown};
    o.end.simulation = SimulationEnd::NotStarted;
    check_text(lines(assess_run(o)), "E 9 ended-before-start: participant 'Odd': it ended before the simulation started: "
                                     "its process ended, so the simulation could not start; the lines [Odd] above show "
                                     "what it wrote\n");
}

TEST_CASE(confirm_tree_reaped_verifies_immediately_after_retry_and_on_timeout)
{
    using vehicle_sil::runner::detail::confirm_tree_reaped;

    // Already reaped: returns true immediately without calling retry_kill.
    int retries = 0;
    CHECK(confirm_tree_reaped([] { return true; }, [&] { ++retries; }, std::chrono::milliseconds(50)));
    CHECK_EQ(retries, 0);

    // Reaped after retry_kill and a couple of polls.
    int polls = 0;
    retries = 0;
    CHECK(confirm_tree_reaped(
        [&] { return ++polls >= 3; },
        [&] { ++retries; },
        std::chrono::milliseconds(200)));
    CHECK_EQ(retries, 1);
    CHECK(polls >= 3);

    // Still unconfirmed after timeout: returns false.
    retries = 0;
    CHECK(!confirm_tree_reaped([] { return false; }, [&] { ++retries; }, std::chrono::milliseconds(10)));
    CHECK_EQ(retries, 1);
}

TEST_CASE(the_ecu_waits_for_the_start_longer_than_the_launcher)
{
    SimulationConfig c;
    using vehicle_sil::runner::detail::ecu_start_timeout_ms;
    CHECK_EQ(ecu_start_timeout_ms({}, false, 8000, 2000), std::int64_t{20000});
    CHECK(ecu_start_timeout_ms({}, false, 8000, 2000) > 8000 + 2000);
    CHECK_EQ(ecu_start_timeout_ms({}, true, 8000, 2000), kMaxMillis);
    CHECK_EQ(ecu_start_timeout_ms({}, false, kMaxMillis, kMaxMillis), kMaxMillis);
    CHECK_EQ(ecu_start_timeout_ms({}, false, kMaxMillis - 10000, 1), kMaxMillis);
}

TEST_CASE(a_participant_is_started_with_its_network_names_after_everything_else)
{
    using vehicle_sil::runner::detail::participant_arguments;
    const auto words = [](const std::vector<std::string>& list) {
        std::string out;
        for (const std::string& word : list)
        {
            out += "[" + word + "]";
        }
        return out + "\n";
    };
    SimulationConfig config;
    ParticipantConfig p;
    p.name = "Engine";
    p.command = {"engine/engine_ecu", "--verbose"};
    const std::string timeout = std::to_string(vehicle_sil::runner::detail::ecu_start_timeout_ms({}, false, 2000, 10000));
    const std::string own = "[--verbose][--name][Engine][--registry-uri][silkit://127.0.0.1:8500][--start-timeout-ms][" + timeout + "]";
    // Without network_names: what it was.
    check_text(words(participant_arguments(config, p, "silkit://127.0.0.1:8500", false, false, 2000, 10000)), own + "\n");
    // In the file's order and direction (<simulation's name>=<executable's name>), after the
    // launcher's own arguments; a line whose two names are the same is not given.
    p.network_names = {NetworkName{"VehicleCAN", "J1939_CAN", 5}, NetworkName{"Body", "Body", 6},
                       NetworkName{"Body CAN", "CAN_B", 7}};
    check_text(words(participant_arguments(config, p, "silkit://127.0.0.1:8500", false, false, 2000, 10000)),
               own + "[--map-network][VehicleCAN=J1939_CAN][--map-network][Body CAN=CAN_B]\n");
    // describe: false: after its command with the placeholders replaced, and a name that looks
    // like a placeholder stays as it is.
    p.describe = false;
    p.command = {"tools/remote", "--uri", "{registry_uri}", "--as", "{name}"};
    p.network_names = {NetworkName{"{name}", "{registry_uri}", 5}};
    check_text(words(participant_arguments(config, p, "silkit://127.0.0.1:8500", false, false, 2000, 10000)),
               "[--uri][silkit://127.0.0.1:8500][--as][Engine][--map-network][{name}={registry_uri}]\n");
    p.network_names.clear();
    check_text(words(participant_arguments(config, p, "silkit://127.0.0.1:8500", false, false, 2000, 10000)), "[--uri][silkit://127.0.0.1:8500][--as][Engine]\n");
}

TEST_CASE(a_participant_is_started_with_its_j1939_nodes_after_its_network_names)
{
    using vehicle_sil::runner::detail::participant_arguments;
    const auto words = [](const std::vector<std::string>& list) {
        std::string out;
        for (const std::string& word : list)
        {
            out += "[" + word + "]";
        }
        return out + "\n";
    };
    SimulationConfig config;
    ParticipantConfig p;
    p.name = "Engine2";
    p.command = {"engine/engine_ecu"};
    const std::string timeout = std::to_string(vehicle_sil::runner::detail::ecu_start_timeout_ms({}, false, 30000, 10000));
    const std::string own = "[--name][Engine2][--registry-uri][silkit://127.0.0.1:8500][--start-timeout-ms][" + timeout + "]";
    // After --map-network, in the file's order; an entry that changes nothing is not given.
    p.network_names = {NetworkName{"VehicleCAN", "J1939_CAN", 5}};
    p.j1939_nodes = {J1939NodeEntry{{"VehicleCAN", j1939::NodeOverride{0x00, 0x01, 2, {}, {}}}, 7},
                     J1939NodeEntry{{"VehicleCAN", j1939::NodeOverride{0x21, {}, {}, {}, {}}}, 8},
                     J1939NodeEntry{{"BodyCAN", j1939::NodeOverride{{}, 0xFE, {}, {}, {}}}, 9}};
    check_text(words(participant_arguments(config, p, "silkit://127.0.0.1:8500", false, false)),
               own + "[--map-network][VehicleCAN=J1939_CAN][--j1939-node][VehicleCAN=from:0x00,address:0x01,identity_number:2]"
                     "[--j1939-node][BodyCAN=address:254]\n");
    // describe: false: after its command with the placeholders replaced.
    p.describe = false;
    p.command = {"tools/remote", "--uri", "{registry_uri}"};
    p.network_names.clear();
    check_text(words(participant_arguments(config, p, "silkit://127.0.0.1:8500", false, false)),
               "[--uri][silkit://127.0.0.1:8500][--j1939-node][VehicleCAN=from:0x00,address:0x01,identity_number:2]"
               "[--j1939-node][BodyCAN=address:254]\n");
}

TEST_CASE(the_command_to_start_a_participant_by_hand_is_quoted_for_the_shell)
{
    using vehicle_sil::runner::detail::shell_command_line;
    const std::vector<std::string> args{"--name", "Engine", "--registry-uri", "silkit://127.0.0.1:8500", "", "a b",
                                        "it's", "say \"hi\"", "C:\\dir\\", "%PATH%", "R&D",
                                        "VehicleCAN=from:0x00,address:0x01", "a;b"};
#ifdef _WIN32
    // As CommandLineToArgvW reads it back: backslashes double only before a quote. A word with ','
    // or ';' in quotes too: PowerShell reads a,b as an array (two arguments) and ';' as an end.
    check_text(shell_command_line("C:\\My ECUs\\engine.exe", args) + "\n",
               "\"C:\\My ECUs\\engine.exe\" --name Engine --registry-uri silkit://127.0.0.1:8500 \"\" \"a b\" it's "
               "\"say \\\"hi\\\"\" C:\\dir\\ %PATH% \"R&D\" \"VehicleCAN=from:0x00,address:0x01\" \"a;b\"\n");
#else
    check_text(shell_command_line("/opt/my ecus/engine", args) + "\n",
               "'/opt/my ecus/engine' --name Engine --registry-uri silkit://127.0.0.1:8500 '' 'a b' 'it'\\''s' "
               "'say \"hi\"' 'C:\\dir\\' %PATH% 'R&D' VehicleCAN=from:0x00,address:0x01 'a;b'\n");
#endif
}

TEST_CASE(a_participants_line_shows_no_c1_control_and_no_broken_utf8)
{
    CHECK(vehicle_sil::runner::detail::printable("a\xC2\x9B" "1m\xC2\xA0" "b") == "a?1m\xC2\xA0" "b"); // C1 CSI, then NBSP
    CHECK(vehicle_sil::runner::detail::printable("\xFF\xC3") == "??");                       // not UTF-8, cut short
    CHECK(vehicle_sil::runner::detail::printable("\xE2\x82\xAC \xF0\x9F\x98\x80") == "\xE2\x82\xAC \xF0\x9F\x98\x80");
    CHECK(vehicle_sil::runner::detail::printable("\xC0\xAF\xED\xA0\x80") == "?????");        // overlong, a surrogate
}

// The limit of the start, in the orders the main thread and the start window's thread can meet
// (no clock: the times are given).
TEST_CASE(the_start_limit_of_a_run_without_manual_participants_is_the_one_set)
{
    using vehicle_sil::runner::detail::StartLimit;
    const StartLimit::Clock::time_point t0{std::chrono::seconds(100)};
    const std::chrono::milliseconds length(5000);
    StartLimit limit;
    CHECK(limit.at() == StartLimit::Clock::time_point::max());
    limit.set(t0 + length, length);
    // Whether participants started by hand are ready does not matter in a run without them.
    for (const bool ready : {false, true})
    {
        const StartLimit::Now now = limit.take(t0 + std::chrono::seconds(1), ready);
        CHECK(now.at == t0 + length);
        CHECK(now.length == length);
        CHECK(!now.after_hold);
    }
    // In the hold: none. After it: anew from its end, and the message says so.
    limit.begin_hold();
    CHECK(limit.take(t0 + std::chrono::hours(1), true).at == StartLimit::Clock::time_point::max());
    const auto released = t0 + std::chrono::hours(2);
    limit.end_hold(released, length, false);
    const StartLimit::Now after = limit.take(released + std::chrono::seconds(1), false);
    CHECK(after.at == released + length);
    CHECK(after.length == length);
    CHECK(after.after_hold);
}

TEST_CASE(the_start_limit_with_manual_participants_begins_when_they_are_ready_and_never_in_the_hold)
{
    using vehicle_sil::runner::detail::StartLimit;
    const StartLimit::Clock::time_point t0{std::chrono::seconds(100)};
    const auto none = StartLimit::Clock::time_point::max();
    const std::chrono::milliseconds length(5000);
    {
        // Ready before the hold: the limit begins at that look, the hold takes it away.
        StartLimit limit;
        limit.set_once_manual_ready(length);
        CHECK(limit.take(t0, false).at == none);
        CHECK(limit.take(t0 + std::chrono::seconds(1), true).at == t0 + std::chrono::seconds(1) + length);
        CHECK(limit.take(t0 + std::chrono::seconds(2), true).at == t0 + std::chrono::seconds(1) + length); // begun once
        limit.begin_hold();
        CHECK(limit.take(t0 + std::chrono::hours(1), true).at == none);
    }
    {
        // The hold begins before the main thread has seen them ready (the window's thread was
        // first): the first look that finds them ready comes in the hold and sets no limit. A
        // limit set here would be one of 0 ms (the hold has no length), and the start would be
        // given up at once.
        StartLimit limit;
        limit.set_once_manual_ready(length);
        limit.begin_hold();
        const StartLimit::Now held = limit.take(t0, true);
        CHECK(held.at == none);
        // After the hold: from the first look that finds them ready, with the length of the start.
        const auto released = t0 + std::chrono::hours(1);
        limit.end_hold(released, length, true);
        CHECK(limit.take(released, false).at == none);
        const StartLimit::Now after = limit.take(released + std::chrono::seconds(3), true);
        CHECK(after.at == released + std::chrono::seconds(3) + length);
        CHECK(after.length == length);
        CHECK(after.after_hold);
    }
}

TEST_CASE(with_bridges_adds_a_participant_for_each_connected_network_after_those_of_the_file)
{
    CheckReport check;
    check.file = "sim.yaml";
    check.config = read_config("vehicle_sil_simulation: 3\n"
                               "networks:\n"
                               "  - { name: ETH, kind: ethernet }\n"
                               "  - { name: CAN1, kind: can }\n"
                               "participants:\n"
                               "  - name: Engine\n"
                               "    command: e\n")
                       .config;
    check.participants.resize(1);
    check.participants[0].status = ParticipantStatus::Described;
    // Without --connect: the same participants.
    CHECK_EQ(vehicle_sil::runner::detail::with_bridges(check).config->participants.size(), std::size_t{1});
    check.outside = {NetworkOutside{"CAN1", "vehicle_sil_vector_xl_bridge", "/t/xl", "virtual:1", "bridge.CAN1", std::nullopt},
                     NetworkOutside{"ETH", "vehicle_sil_ethernet_bridge", "/t/eth", "eth0", "bridge.ETH", std::nullopt}};
    const CheckReport run = vehicle_sil::runner::detail::with_bridges(check);
    CHECK(run.config->participants.size() == 3 && run.participants.size() == 3);
    if (run.config->participants.size() != 3 || run.participants.size() != 3)
    {
        return;
    }
    CHECK(run.config->participants[0].name == "Engine" && run.config->participants[0].role == ParticipantRole::Ecu);
    const ParticipantConfig& can = run.config->participants[1];
    CHECK(can.name == "bridge.CAN1" && can.command == std::vector<std::string>{"vehicle_sil_vector_xl_bridge"} && can.role == ParticipantRole::Bridge && !can.required &&
          can.enabled && !can.manual);
    CHECK_EQ(can.line, std::size_t{4});
    CHECK(run.config->participants[2].name == "bridge.ETH" && run.config->participants[2].line == 3);
    CHECK(run.participants[1].status == ParticipantStatus::NotChecked && run.participants[1].executable == "/t/xl" &&
          !run.participants[1].ecu);
    CHECK(run.participants[2].executable == "/t/eth");
    // The check itself is left as it was.
    CHECK_EQ(check.config->participants.size(), std::size_t{1});
}

TEST_CASE(the_line_of_a_bridge_that_says_why_it_ended)
{
    const auto failure = [](std::initializer_list<const char*> lines) {
        vehicle_sil::config::detail::LastLine last;
        for (const char* line : lines)
        {
            last.add(line);
        }
        return last.failure();
    };
    // A failure while it ran: what it writes after the FAIL line is not why.
    check_text(failure({"[eth-bridge] bridging SIL Kit network 'ETH' (participant bridge.ETH) <-> pcap 'eth0'; Ctrl+C to stop",
                        "[eth-bridge] FAIL: reading from 'eth0' failed: the interface went down\r",
                        "[eth-bridge] stopping", "[eth-bridge] stats silkit_to_ext=12 ext_to_silkit=11", "[eth-bridge] stopped"}),
               "[eth-bridge] FAIL: reading from 'eth0' failed: the interface went down");
    // Killed: no line says why (not its start line).
    check_text(failure({"[eth-bridge] bridging SIL Kit network 'ETH' (participant bridge.ETH) <-> pcap 'eth0'; Ctrl+C to stop"}),
               "");
    // It could not set up.
    check_text(failure({"[bridge] FAIL setup: no physical CAN channel 9; available: 1=\"Channel 1\""}),
               "[bridge] FAIL setup: no physical CAN channel 9; available: 1=\"Channel 1\"");
    // An argument it refuses (no tag), and a tag that is not one (a space in it) does not hide the word.
    check_text(failure({"error: --interface must not be empty", "Run 'vehicle_sil_ethernet_bridge --help' for the options."}),
               "error: --interface must not be empty");
    check_text(failure({"[not a tag] FAIL"}), "");
}

TEST_CASE(behind_real_time_says_that_what_is_connected_outside_does_not_wait)
{
    RunOutcome o = passed_run();
    o.timing.speed = 1.0;
    o.timing.time_step_ms = 10;
    o.timing.paced_steps = 100;
    o.timing.late_steps = 3;
    o.timing.max_late_ms = 40;
    o.timing.slipped_ms = 90;
    o.timing.late_tolerance_ms = 20;
    const auto message = [](const RunOutcome& outcome) {
        for (const Finding& f : assess_run(outcome))
        {
            if (f.code == "behind-real-time")
            {
                CHECK(f.severity == Severity::Warning);
                return f.message;
            }
        }
        return std::string();
    };
    const std::string plain = message(o);
    CHECK(plain.find("a device attached in real time got the ECUs' messages late by up to that. Lower the speed") !=
          std::string::npos);
    o.time_lock = TimeLock{true, {"ETH"}, {}};
    CHECK(message(o).find("got the ECUs' messages late by up to that (--connect connects ETH to a real bus: what is "
                          "connected there does not wait, so the run was that far off from it). Lower the speed") !=
          std::string::npos);
    // With --time-policy free the run is not kept to real time: the plain message.
    o.time_lock = TimeLock{false, {"ETH"}, {}};
    check_text(message(o), plain);

    // When a run aborted due to participant failure (participant-failed), behind-real-time
    // collapses to a concise 1-line summary instead of the verbose tuning paragraph.
    RunOutcome aborted = o;
    aborted.end.simulation = SimulationEnd::Aborted;
    aborted.end.failed_participant = "Engine";
    aborted.participants[0].ending = Ending::Exited;
    aborted.participants[0].exit = ExitStatus{2, std::nullopt};
    const std::string aborted_msg = message(aborted);
    check_text(aborted_msg,
               "the simulation fell behind real time before it aborted (3 of 100 paced steps late, max 40 ms, "
               "slipped 90 ms; see participant-failed above)");
    CHECK(aborted_msg.find("Lower the speed") == std::string::npos);

    // A timeout-aborted run without participant-failed keeps the full behind-real-time paragraph.
    RunOutcome timed_out = o;
    timed_out.end.simulation = SimulationEnd::Aborted;
    timed_out.end.timed_out = true;
    timed_out.end.timeout_ms = 3000;
    check_text(message(timed_out), plain);
}

TEST_CASE(two_networks_whose_bridges_report_one_device_under_two_names_are_connect_target_shared)
{
    RunOutcome o = connected_run(stopped_bridge(0));
    o.outside[0].tool = "vehicle_sil_ethernet_bridge";
    o.outside[0].link.device = "ab12";
    ParticipantRun second = stopped_bridge(0);
    second.name = "bridge.ETH2";
    second.line = 4;
    second.for_network = "ETH2";
    o.participants.push_back(second);
    o.outside.push_back(RunOutside{"ETH2", "br0", "bridge.ETH2", std::nullopt, std::nullopt});
    o.outside[1].tool = "vehicle_sil_ethernet_bridge";
    o.outside[1].link.device = "ab12";
    const std::string found = lines(assess_run(o));
    CHECK(found.find("W 0 connect-target-shared: networks 'ETH' and 'ETH2': --connect gives them the same device under two names "
                     "('eth0' and 'br0'; the bridges report one device): the frames of both networks are mixed there: ") == 0);
    // The same name twice: the check has said it.
    o.outside[1].target = "eth0";
    CHECK(assess_run(o).empty());
    // Another device, or one that is not known: nothing.
    o.outside[1].target = "br0";
    o.outside[1].link.device = "cd34";
    CHECK(assess_run(o).empty());
    o.outside[1].link.device.clear();
    o.outside[0].link.device.clear();
    CHECK(assess_run(o).empty());

    // Vector XL virtual channels on the same virtual device already reported by pre-check
    // (same resolved_device): assess_run must NOT emit a duplicate connect-target-shared warning.
    RunOutcome xl = connected_run(stopped_bridge(0));
    xl.outside[0].network = "CAN1";
    xl.outside[0].target = "virtual:1";
    xl.outside[0].participant = "bridge.CAN1";
    xl.outside[0].tool = "vehicle_sil_vector_xl_bridge";
    xl.outside[0].resolved_device = "xl-virtual-1-0";
    xl.outside[0].link.device = "fc73be5dedc49053";
    ParticipantRun can2 = stopped_bridge(0);
    can2.name = "bridge.CAN2";
    can2.line = 4;
    can2.for_network = "CAN2";
    xl.participants.push_back(can2);
    xl.outside.push_back(RunOutside{"CAN2", "virtual:2", "bridge.CAN2", std::nullopt, std::nullopt,
                                    "vehicle_sil_vector_xl_bridge", "xl-virtual-1-0"});
    xl.outside[1].link.device = "fc73be5dedc49053";
    CHECK(assess_run(xl).empty());

    // If pre-check resolved two distinct virtual scopes but runtime bridges unexpectedly report
    // the same link.device, alias detection MUST still warn.
    xl.outside[1].resolved_device = "xl-virtual-1-1";
    const std::string xlAlias = lines(assess_run(xl));
    CHECK(xlAlias.find("W 0 connect-target-shared: networks 'CAN1' and 'CAN2': --connect gives them the same device under "
                       "two names ('virtual:1' and 'virtual:2'") == 0);
}

TEST_CASE(a_link_that_stayed_down_is_connect_lost_with_the_time_it_was_waited_for)
{
    RunOutcome o = connected_run(stopped_bridge(0));
    o.outside[0].tool = "vehicle_sil_ethernet_bridge";
    o.outside[0].link.down_count = 1;
    o.outside[0].link.down_total = 31s;
    o.outside[0].link.lost = "link down for 30 s";
    o.end.simulation = SimulationEnd::Aborted;
    o.end.failed_participant = "bridge.ETH";
    const std::string found = lines(assess_run(o));
    CHECK(found.find("E 3 connect-lost: network 'ETH': the connection to the real bus (eth0) was lost while the simulation was "
                     "running: bridge.ETH reported link down for 30 s") == 0);
    // connect-lost says it: not the same again.
    CHECK(found.find("outside-link-down") == std::string::npos);
    CHECK(vehicle_sil::runner::detail::settled_findings(o).empty());
}

TEST_CASE(why_a_run_ended_is_decided_by_the_setup_then_by_what_asked_first_then_by_the_simulation)
{
    using vehicle_sil::runner::end_reason;
    using vehicle_sil::runner::EndReason;
    using vehicle_sil::runner::StopKind;
    CHECK(end_reason(passed_run()) == EndReason::Completed);
    RunOutcome ended = passed_run();
    ended.end.simulation = SimulationEnd::Ended;
    CHECK(end_reason(ended) == EndReason::Completed);
    // The launcher stopped the simulation because the scenario was over: completed, not stopped.
    ended.end.stopped_by_scenario = true;
    CHECK(end_reason(ended) == EndReason::Completed);
    RunOutcome aborted = passed_run();
    aborted.end.simulation = SimulationEnd::Aborted;
    CHECK(end_reason(aborted) == EndReason::Failed);
    aborted.end.simulation = SimulationEnd::NotStarted;
    CHECK(end_reason(aborted) == EndReason::Failed);
    CHECK(end_reason(stopped_run("stop command", StopKind::Operator)) == EndReason::Stopped);
    CHECK(end_reason(stopped_run("control server stop", StopKind::Operator)) == EndReason::Stopped);
    CHECK(end_reason(stopped_run("SIGINT", StopKind::Signal)) == EndReason::Interrupted);
    CHECK(end_reason(stopped_run("end of input", StopKind::Supervisor)) == EndReason::Interrupted);
    CHECK(end_reason(stopped_run("output closed", StopKind::Supervisor)) == EndReason::Interrupted);
    // An operator's stop that came only while the participants were ending did not end the
    // simulation: its own end stays (failed, or completed).
    RunOutcome late = stopped_run("stop command", StopKind::Operator);
    late.end.simulation = SimulationEnd::Aborted;
    late.end.interrupted_while_ending = true;
    CHECK(end_reason(late) == EndReason::Failed);
    late.end.simulation = SimulationEnd::ReachedStopAt;
    CHECK(end_reason(late) == EndReason::Completed);
    late.end.simulation = SimulationEnd::Ended;
    late.end.stopped_by_scenario = true;
    CHECK(end_reason(late) == EndReason::Completed);
    // ... unless it cut short the end of a required participant still running: then it decided
    // how that one ended (asked to stop, or ended by force). An optional one does not count.
    RunOutcome cut = late;
    cut.participants[0].ending = Ending::Stopped;
    cut.participants[0].end_cut_short = true;
    CHECK(end_reason(cut) == EndReason::Stopped);
    cut.participants[0].ending = Ending::Killed;
    CHECK(end_reason(cut) == EndReason::Stopped);
    cut.participants[0].required = false;
    CHECK(end_reason(cut) == EndReason::Completed);
    // An interrupt decides at any time, also while the participants were ending.
    RunOutcome lateSignal = late;
    lateSignal.end.interrupted_by = "SIGINT";
    lateSignal.end.interrupted_kind = StopKind::Signal;
    CHECK(end_reason(lateSignal) == EndReason::Interrupted);
    lateSignal.end.interrupted_by = "output closed";
    lateSignal.end.interrupted_kind = StopKind::Supervisor;
    CHECK(end_reason(lateSignal) == EndReason::Interrupted);
    // A set-up that failed is stronger than a stop.
    late.setup.error = "no registry";
    CHECK(end_reason(late) == EndReason::SetupFailed);
    check_text(vehicle_sil::runner::end_reason_name(EndReason::Completed), "completed");
    check_text(vehicle_sil::runner::end_reason_name(EndReason::Stopped), "stopped");
    check_text(vehicle_sil::runner::end_reason_name(EndReason::Interrupted), "interrupted");
    check_text(vehicle_sil::runner::end_reason_name(EndReason::Failed), "failed");
    check_text(vehicle_sil::runner::end_reason_name(EndReason::SetupFailed), "setup_failed");
}

TEST_CASE(the_end_of_a_failed_simulation_says_who_failed_and_why_as_far_as_it_is_known)
{
    using vehicle_sil::runner::detail::failure_clause;
    OutcomeEnd end;
    end.failed_participant = "Bms";
    std::vector<ParticipantRun> participants(2);
    participants[0].name = "Vcu";
    participants[1].name = "Bms";
    const std::vector<RunOutside> none;
    // Only who.
    check_text(failure_clause(end, participants, none), "it was aborted because participant 'Bms' failed");
    // What the controller saw.
    end.failure_reason = "left the simulation (state Error): it failed or lost its connection; see its log for the cause";
    check_text(failure_clause(end, participants, none),
               "it was aborted because participant 'Bms' failed: it left the simulation (state Error): it failed or lost "
               "its connection; see its log for the cause");
    // Its process ended by itself: how, as the finding participant-failed says it.
    participants[1].ending = Ending::Exited;
    participants[1].exit = ExitStatus{1, std::nullopt};
    check_text(failure_clause(end, participants, none), "it was aborted because participant 'Bms' failed: its process exited with code 1");
    participants[1].exit = ExitStatus{0, SIGABRT};
    check_text(failure_clause(end, participants, none),
               "it was aborted because participant 'Bms' failed: its process was ended by signal " +
                   vehicle_sil::process::signal_name(SIGABRT));
    // The exit of a process that the launcher ended is not why it failed.
    participants[1].ending = Ending::Killed;
    check_text(failure_clause(end, participants, none),
               "it was aborted because participant 'Bms' failed: it left the simulation (state Error): it failed or lost "
               "its connection; see its log for the cause");
}

TEST_CASE(the_end_of_a_simulation_that_the_run_stopped_for_its_bridge_says_what_happened_to_the_network)
{
    using vehicle_sil::runner::detail::failure_clause;
    OutcomeEnd end;
    end.failed_participant = "bridge.can0";
    std::vector<ParticipantRun> participants(2);
    participants[0].name = "Vcu";
    participants[1].name = "bridge.can0";
    participants[1].for_network = "CAN";
    std::vector<RunOutside> outside(1);
    outside[0].network = "CAN";
    outside[0].target = "can0";
    outside[0].participant = "bridge.can0";
    // Neither: as any participant.
    check_text(failure_clause(end, participants, outside), "it was aborted because participant 'bridge.can0' failed");
    // Its link stayed down (RunWatch, OutsideState::lost()): the bridge went on, the network was lost.
    outside[0].link.lost = "link down for 30 s";
    check_text(failure_clause(end, participants, outside),
               "it was aborted because the connection of network 'CAN' to the real bus (can0) was lost: bridge.can0 "
               "reported link down for 30 s");
    // --strict and a device that a bridge outside the run uses too: the run's own bridge is not to blame.
    outside[0].link.shared_stop = OutsideLink::SharedStop::AfterDelay;
    check_text(failure_clause(end, participants, outside),
               "it was aborted because the device of network 'CAN' (can0) was also used by a vehicle-sil bridge that is "
               "not part of this run, and --strict does not keep a run on a shared device");
    // A participant that is no bridge of the network is told as before, whatever the network says.
    end.failed_participant = "Vcu";
    check_text(failure_clause(end, participants, outside), "it was aborted because participant 'Vcu' failed");
}

TEST_CASE(the_end_of_a_run_whose_simulation_did_not_run_says_why_as_far_as_it_is_known)
{
    using vehicle_sil::runner::StopKind;
    using vehicle_sil::runner::detail::start_failure_clause;
    RunOutcome o = passed_run();
    o.end.simulation = SimulationEnd::NotStarted;
    o.end.failed_participant.clear();
    // Nothing known: the refusals say that the simulation is over or did not start.
    check_text(start_failure_clause(o), "");
    o.start.error = "the registry refused the controller";
    check_text(start_failure_clause(o), "it did not start: the registry refused the controller");
    o.start.timed_out = true;
    o.start.timeout_ms = 30000;
    check_text(start_failure_clause(o), "it did not start: the required participants did not all join within 30000 ms");
    o.start.timed_out_before_start = true;
    o.start.timed_out_waiting_for = "Late (manual) has not joined";
    o.end.timeout_ms = 5000;
    check_text(start_failure_clause(o), "it did not start within --timeout-ms (5000 ms): Late (manual) has not joined");
    o.end.interrupted_by = "control server stop";
    o.end.interrupted_kind = StopKind::Operator;
    check_text(start_failure_clause(o), "it was stopped by a stop request before it started");
    // A participant that failed before the start, with how its process ended.
    o.end.failed_participant = o.participants.at(0).name;
    o.participants.at(0).ending = Ending::ExitedBeforeStart;
    o.participants.at(0).exit = ExitStatus{3, std::nullopt};
    check_text(start_failure_clause(o),
               "it did not start because participant '" + o.participants.at(0).name + "' failed: its process exited with code 3");
    // What was to be done before the start failed: the simulation had started and was aborted.
    o.start.before_start_error = "the scenario could not be set up";
    check_text(start_failure_clause(o),
               "it was aborted right after it started because what was to be done before it failed: the scenario could "
               "not be set up");
}

TEST_CASE(run_watch_wakes_immediately_on_non_signal_stop_for_plain_and_scenario_runs)
{
    using namespace vehicle_sil::runner::detail;
    using Clock = std::chrono::steady_clock;
    namespace orch = SilKit::Services::Orchestration;

    for (const bool with_scenario : {false, true})
    {
        for (const bool via_publish : {false, true})
        {
            CheckReport check;
            check.file = "sim.yaml";
            check.config.emplace();
            ParticipantConfig member;
            member.name = "Member";
            check.config->participants.push_back(member);
            check.participants.emplace_back();
            RunPlan plan = plan_run(check, nullptr, ".", RunChoices{});
            plan.poll = vehicle_sil::test::scaled_timeout(10s); // Without stop wake, watching would sleep up to the poll limit.
            RunObservers observers;
            StopRequests stops;
            RunControls controls(stops, true, {}, with_scenario);
            controls.set_time_lock({});
            Scenario read;
            RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, with_scenario ? &read : nullptr, controls, controls.time()};
            RunOutcome outcome = planned_outcome(plan);
            RunOutput output(ctx);
            RunControl control(ctx, output);
            RunSamples samples({}, {});
            RunCanRecorder can_recorder;
            RunParticipants participants(ctx, output, outcome, plan.base);
            RunFaultSimulator fault_sim(ctx, output);
            RunNotes notes(ctx, participants);
            RunScenario scenario(ctx, output, control, samples, can_recorder);
            RunRecorder recorder(ctx, control, samples, can_recorder);
            RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, participants, fault_sim, outcome);
            RunWatch watch(ctx, output, notes, samples, scenario, recorder, can_recorder, start, participants, fault_sim, outcome);

            vehicle_sil::unit::InProcessRegistry registry;
            SimulationControllerOptions options;
            options.registry_uri = registry.uri;
            options.required_participants = {"Member"};
            options.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
            SimulationController controller(options);
            auto peer = std::make_unique<ParticipantRuntime>(
                vehicle_sil::unit::coordinated_options("Member", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
            peer->set_step_handler([](SimTime, SimDuration) {});
            vehicle_sil::unit::start_together(controller, {peer.get()}, 30s);
            CHECK(controller.wait_until_paused(vehicle_sil::test::scaled_timeout(10s)).has_value());

            RunWatch::Watched watched;
            std::thread watcher([&] { watched = watch.watch(controller); });
            std::this_thread::sleep_for(30ms);

            const auto t0 = Clock::now();
            if (via_publish)
            {
                stops.request(vehicle_sil::runner::stop_source::kEndOfInput);
                controls.publish();
            }
            else
            {
                Command stop;
                stop.name = "stop";
                stop.accepted = true;
                CHECK(controls.time().apply(stop, "stdin", [&stops] {
                    stops.request(vehicle_sil::runner::stop_source::kStopCommand);
                }).accepted);
            }
            watcher.join();
            const auto elapsed = Clock::now() - t0;
            peer->stop("test done");

            CHECK(watched.result.end == WatchEnd::Interrupted);
            CHECK(!watched.for_scenario);
            CHECK(watched.result.state == std::optional<orch::ParticipantState>(orch::ParticipantState::Shutdown));
            CHECK(elapsed < vehicle_sil::test::scaled_timeout(2s));
        }
    }
}

#ifndef _WIN32
namespace {

void bind_unix_socket(const std::filesystem::path& path)
{
    sockaddr_un addr{};
    addr.sun_family = AF_UNIX;
    const std::string native = path.native();
    CHECK(native.size() < sizeof(addr.sun_path));
    const int fd = ::socket(AF_UNIX, SOCK_STREAM, 0);
    CHECK(fd >= 0);
    std::memcpy(addr.sun_path, native.c_str(), native.size() + 1);
    const int rc = ::bind(fd, reinterpret_cast<const sockaddr*>(&addr), sizeof(addr));
    ::close(fd);
    CHECK(rc == 0);
}

struct ScopedPathCleanup
{
    std::filesystem::path path;
    ~ScopedPathCleanup()
    {
        if (!path.empty())
        {
            std::error_code ignored;
            std::filesystem::remove_all(path, ignored);
        }
    }
};

struct RunnerEnvGuard
{
    std::string name;
    std::optional<std::string> previous;
    explicit RunnerEnvGuard(const char* key) : name(key)
    {
        if (const char* current = std::getenv(key); current != nullptr)
        {
            previous = current;
        }
    }
    ~RunnerEnvGuard()
    {
        if (previous)
        {
            static_cast<void>(::setenv(name.c_str(), previous->c_str(), 1));
        }
        else
        {
            static_cast<void>(::unsetenv(name.c_str()));
        }
    }
};

} // namespace
#endif

TEST_CASE(run_socket_dir_cleans_only_matching_sockets_and_resists_tampering)
{
    using vehicle_sil::runner::detail::RunSocketDir;
#ifdef _WIN32
    RunSocketDir dir;
    CHECK(dir.path().empty());
    dir.ensure_created();
    CHECK(dir.path().empty());
    dir.cleanup();
    CHECK(dir.path().empty());
#else
    namespace fs = std::filesystem;
    const RunnerEnvGuard tmpdir_guard("TMPDIR");
    CHECK(::setenv("TMPDIR", "/tmp", 1) == 0);

    // 1. Normal lifecycle: 0700 directory, removes matching socket and empty dir, idempotent.
    {
        RunSocketDir dir;
        CHECK(dir.path().empty());
        dir.ensure_created();
        CHECK(!dir.path().empty());
        const fs::path created = dir.path();
        dir.ensure_created();
        CHECK(dir.path() == created.native());

        struct stat st{};
        CHECK(::lstat(created.c_str(), &st) == 0);
        CHECK(S_ISDIR(st.st_mode));
        CHECK((st.st_mode & 0777) == 0700);

        const fs::path sock = created / "vsil-0123456789abcdef.silkit";
        bind_unix_socket(sock);
        CHECK(fs::exists(sock));

        dir.cleanup();
        CHECK(dir.path().empty());
        CHECK(!fs::exists(sock));
        CHECK(!fs::exists(created));
        dir.cleanup(); // idempotent
    }

    // 2. Non-sockets, symlinks (even to sockets), subdirs and non-matching names are untouched;
    //    rmdir leaves the non-empty directory intact.
    {
        StartBoundaryDirectory external;
        const fs::path target_file = external.path / "keep.txt";
        {
            std::ofstream out(target_file);
            out << "keep";
            CHECK(out.good());
        }
        const fs::path target_sock = external.path / "keep.sock";
        bind_unix_socket(target_sock);

        RunSocketDir dir;
        dir.ensure_created();
        const fs::path created = dir.path();
        ScopedPathCleanup guard{created};

        const fs::path matching_sock = created / "vsil-0123456789abcdef.silkit";
        const fs::path regular_file = created / "vsil-1111111111111111.silkit";
        const fs::path symlink_to_file = created / "vsil-2222222222222222.silkit";
        const fs::path symlink_to_sock = created / "vsil-3333333333333333.silkit";
        const fs::path subdir = created / "vsil-4444444444444444.silkit";
        const fs::path other_sock = created / "other.silkit";
        const fs::path upper_sock = created / "vsil-0123456789ABCDEF.silkit";

        bind_unix_socket(matching_sock);
        {
            std::ofstream out(regular_file);
            out << "not-a-socket";
            CHECK(out.good());
        }
        fs::create_symlink(target_file, symlink_to_file);
        fs::create_symlink(target_sock, symlink_to_sock);
        fs::create_directory(subdir);
        bind_unix_socket(other_sock);
        bind_unix_socket(upper_sock);

        dir.cleanup();
        CHECK(dir.path().empty());
        CHECK(!fs::exists(matching_sock));
        CHECK(fs::exists(created));
        CHECK(fs::is_regular_file(regular_file));
        CHECK(fs::is_symlink(symlink_to_file));
        CHECK(fs::is_symlink(symlink_to_sock));
        CHECK(fs::exists(target_file));
        CHECK(fs::exists(target_sock));
        CHECK(fs::is_directory(subdir));
        CHECK(fs::exists(other_sock));
        CHECK(fs::exists(upper_sock));
    }

    // 3. Directory swapped for another directory (different inode) -> untouched.
    {
        RunSocketDir dir;
        dir.ensure_created();
        const fs::path created = dir.path();
        ScopedPathCleanup guard{created};

        // Create decoy while `created` still exists so it gets a distinct inode.
        const fs::path decoy = created.parent_path() / (created.filename().string() + "-decoy");
        ScopedPathCleanup decoy_guard{decoy};
        fs::create_directory(decoy);
        const fs::path decoy_sock = decoy / "vsil-aaaaaaaaaaaaaaaa.silkit";
        bind_unix_socket(decoy_sock);

        CHECK(::rmdir(created.c_str()) == 0);
        fs::rename(decoy, created);
        decoy_guard.path.clear();

        dir.cleanup();
        CHECK(fs::exists(created / "vsil-aaaaaaaaaaaaaaaa.silkit"));
    }

    // 4. Directory swapped for a symlink -> untouched.
    {
        StartBoundaryDirectory target;
        const fs::path target_sock = target.path / "vsil-bbbbbbbbbbbbbbbb.silkit";
        bind_unix_socket(target_sock);

        RunSocketDir dir;
        dir.ensure_created();
        const fs::path created = dir.path();
        ScopedPathCleanup guard{created};

        CHECK(::rmdir(created.c_str()) == 0);
        fs::create_symlink(target.path, created);

        dir.cleanup();
        CHECK(fs::is_symlink(created));
        CHECK(fs::exists(target_sock));
    }

    // 5. Long TMPDIR falls back to /tmp so "<dir>/vsil-<16hex>.silkit" fits sun_path.
    {
        StartBoundaryDirectory root;
        fs::path long_tmp = root.path;
        constexpr std::size_t kMaxSunPath = sizeof(sockaddr_un::sun_path) - 1;
        while (long_tmp.native().size() + 1 + 11 + 1 + 28 <= kMaxSunPath)
        {
            long_tmp /= "abcdefghij";
        }
        fs::create_directories(long_tmp);

        const RunnerEnvGuard tmpdir("TMPDIR");
        CHECK(::setenv("TMPDIR", long_tmp.c_str(), 1) == 0);

        RunSocketDir dir;
        dir.ensure_created();
        CHECK(dir.path().rfind("/tmp/vsil-", 0) == 0);
        const fs::path created = dir.path();
        dir.cleanup();
        CHECK(!fs::exists(created));
    }
#endif
}

TEST_CASE(note_time_tells_settled_pauses_without_an_event_stream)
{
    using namespace vehicle_sil::runner::detail;
    vehicle_sil::runner::test::run_controls_support::Told told(true, false, false);
    RunControls& controls = told.controls;
    RunPlan plan;
    plan.check.config.emplace();
    RunObservers observers;
    RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
    RunOutcome outcome = planned_outcome(plan);
    RunOutput output(ctx);
    RunParticipants participants(ctx, output, outcome, plan.base);
    RunNotes notes(ctx, participants);

    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"Member"};
    options.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
    SimulationController controller(options);
    ParticipantRuntime peer(vehicle_sil::unit::coordinated_options("Member", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
    peer.set_step_handler([](SimTime, SimDuration) {});
    attach_controller(controls.time(), controller, 10, std::nullopt);

    // Force the order where Running is published before the gate settles at zero.
    controls.set_phase(Phase::Running);
    CHECK(!told.states.back().paused_at_ns);
    vehicle_sil::unit::start_together(controller, {&peer}, 30s);
    CHECK(controller.wait_until_paused(vehicle_sil::test::scaled_timeout(10s)) == SimTime{});
    notes.note_time(controller, TimeNote::Start);
    CHECK(told.states.back() == controls.state());
    CHECK(told.states.back().paused && told.states.back().paused_at_ms == 0 && told.states.back().paused_at_ns == 0);
    const auto count = told.states.size();
    notes.note_time(controller, TimeNote::Poll);
    CHECK(told.states.size() == count);

    controller.run_until(SimTime{} + 20ms);
    CHECK(controller.wait_until_paused(vehicle_sil::test::scaled_timeout(10s)) == SimTime{} + 20ms);
    notes.note_time(controller, TimeNote::Poll);
    CHECK(told.states.back() == controls.state());
    CHECK(told.states.back().paused_at_ns == 20'000'000);

    controls.time().detach();
    controller.stop("test done");
    peer.stop("test done");
}

TEST_CASE(note_time_emits_time_and_state_from_one_gate_snapshot)
{
    using vehicle_sil::runner::detail::attach_controller;
    using vehicle_sil::runner::detail::RunContext;
    using vehicle_sil::runner::detail::RunNotes;
    using vehicle_sil::runner::detail::RunOutput;
    using vehicle_sil::runner::detail::RunParticipants;
    using vehicle_sil::runner::detail::TimeNote;

    struct RecordingEvents : RunEvents
    {
        std::mutex mutex;
        std::vector<std::string> recorded;
        std::function<void(const TimeEvent&)> on_time;
        void record(std::string entry)
        {
            const std::lock_guard lock(mutex);
            recorded.push_back(std::move(entry));
        }
        void clear()
        {
            const std::lock_guard lock(mutex);
            recorded.clear();
        }
        std::vector<std::string> snapshot()
        {
            const std::lock_guard lock(mutex);
            return recorded;
        }
        void registry(const std::string&) override {}
        void control_server(const std::string&, bool, bool) override {}
        void participant(const std::string&, ParticipantState) override {}
        void participant_not_started(const std::string&, const std::string&) override {}
        void participant_failed(const std::string&, std::string_view, const std::string&) override {}
        void participant_started(const std::string&, long, const std::vector<std::string>&, const std::string&) override {}
        void participant_ended(const std::string&, const ExitStatus&) override {}
        void participant_manual(const std::string&, const std::vector<std::string>&, const std::string&,
                                const std::string&, const std::vector<std::pair<std::string, std::string>>&) override
        {
        }
        void control_link(const std::string&, std::string_view, std::optional<std::size_t>, std::optional<int>) override {}
        void scenario_step(const ScenarioStepRun&) override {}
        void log(const std::string&, const std::string&) override {}
        void can_status(std::string_view, const std::vector<std::string>&) override {}
        void can_batch(const std::vector<std::string>&,
                       std::span<const vehicle_sil::runner::CapturedCanFrame>) override
        {
        }
        void can_dropped(const std::vector<std::pair<std::string, std::uint64_t>>&,
                         const std::vector<std::pair<std::string, std::uint64_t>>&) override
        {
        }
        void outside(const std::string&, std::uint64_t, std::uint64_t) override {}
        void finding(const std::string&, const Finding&) override {}
        void time(const TimeEvent& e) override
        {
            record("time:" + std::to_string(e.sim_ms));
            if (on_time)
            {
                on_time(e);
            }
        }
        std::size_t waiting_events() const override { return 0; }
    };

    RunPlan plan;
    plan.check.file = "sim.yaml";
    plan.check.config.emplace();
    RunObservers observers;
    StopRequests stops;
    RecordingEvents events;
    RunControls::Observers ctrl_obs;
    ctrl_obs.on_command = [&](const Command& command, std::string_view) {
        events.record("command:" + command.name.value_or(""));
    };
    ctrl_obs.on_state = [&](const RunState& state) {
        events.record(std::string("state:") + (state.paused ? "paused:" : "going:") +
                      (state.paused_at_ms ? std::to_string(*state.paused_at_ms) : "null"));
    };
    RunControls controls(stops, /*start_paused=*/true, std::move(ctrl_obs), /*scenario=*/false);
    controls.set_time_lock({});
    RunContext ctx{plan.config(), plan.check, plan, observers, &events, nullptr, controls, controls.time()};
    RunOutcome outcome = planned_outcome(plan);
    RunOutput output(ctx);
    RunParticipants participants(ctx, output, outcome, plan.base);
    RunNotes notes(ctx, participants);

    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions options;
    options.registry_uri = registry.uri;
    options.required_participants = {"Member"};
    options.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
    SimulationController controller(options);
    auto peer = std::make_unique<ParticipantRuntime>(
        vehicle_sil::unit::coordinated_options("Member", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
    peer->set_step_handler([](SimTime, SimDuration) {});
    attach_controller(controls.time(), controller, 10, std::nullopt);
    vehicle_sil::unit::start_together(controller, {peer.get()}, 30s);
    CHECK(controller.wait_until_paused(vehicle_sil::test::scaled_timeout(10s)) == std::optional<SimTime>(SimTime{}));

    controls.set_phase(Phase::Running);
    events.clear();

    notes.note_time(controller, TimeNote::Start);
    CHECK((events.snapshot() == std::vector<std::string>{"time:0"}));

    // 1. Single TimeState snapshot: advance the controller directly to 30 ms without updating
    // RunControls::told_ (still paused:0), then mutate the gate inside events.time(). Both time
    // and state must still reflect the single snapshot taken at the start of note_time().
    controller.run_until(SimTime{} + 30ms);
    CHECK(controller.wait_until_paused(vehicle_sil::test::scaled_timeout(10s)) == std::optional<SimTime>(SimTime{} + 30ms));

    events.clear();
    events.on_time = [&](const TimeEvent&) { controller.resume(); };
    notes.note_time(controller, TimeNote::Poll);
    events.on_time = nullptr;
    CHECK((events.snapshot() == std::vector<std::string>{"time:30", "state:paused:30"}));

    // 2. Mutex atomicity across time + state: a concurrent command applied while events.time() runs
    // must wait for TimeCommands' mutex until the look's state has been published.
    controller.pause();
    const auto settled = controller.wait_until_paused(vehicle_sil::test::scaled_timeout(10s));
    CHECK(settled.has_value());
    const SimTime next_target = *settled + 30ms;
    const std::int64_t next_ms = std::chrono::duration_cast<std::chrono::milliseconds>(next_target.time_since_epoch()).count();
    controller.run_until(next_target);
    CHECK(controller.wait_until_paused(vehicle_sil::test::scaled_timeout(10s)) == std::optional<SimTime>(next_target));

    events.clear();
    std::promise<void> started;
    std::future<void> ready = started.get_future();
    bool racer_accepted = false;
    std::thread racer;
    events.on_time = [&](const TimeEvent&) {
        racer = std::thread([&] {
            started.set_value();
            Command resume;
            resume.name = "resume";
            racer_accepted = controls.time().apply(resume, "stdin").accepted;
        });
        ready.wait();
        std::this_thread::sleep_for(20ms); // time enough for racer to enter apply() if unlocked
    };
    notes.note_time(controller, TimeNote::Poll);
    events.on_time = nullptr;
    racer.join();
    CHECK(racer_accepted);
    const std::string next_text = std::to_string(next_ms);
    CHECK((events.snapshot() == std::vector<std::string>{"time:" + next_text, "state:paused:" + next_text,
                                                         "command:resume", "state:going:null"}));

    controls.time().detach();
    controller.stop("test done");
    peer->stop("test done");
}

TEST_CASE(exit_code_text_explains_windows_dll_ntstatus_without_duplicating_prefix)
{
    using vehicle_sil::process::ExitStatus;
    using vehicle_sil::runner::detail::exit_code_text;
    using vehicle_sil::runner::detail::exit_text;

    const auto missing = static_cast<int>(0xC0000135u);
    const auto mismatch = static_cast<int>(0xC0000139u);
    const auto ctrlc = static_cast<int>(0xC000013Au);
    const auto crash = static_cast<int>(0xC0000005u);

    check_text(exit_code_text(0), "0");
    check_text(exit_code_text(crash), "0xC0000005");
    check_text(exit_code_text(ctrlc), "0xC000013A (Windows ended it on a Ctrl+C, a Ctrl+Break or a closed console)");
    check_text(exit_code_text(missing), "0xC0000135 (Windows did not find a DLL that it needs)");
    check_text(exit_code_text(mismatch),
               "0xC0000139 (a DLL that it needs is of another version: a function in it is missing)");

    check_text(exit_text(ExitStatus{missing, std::nullopt}),
               "exited with code 0xC0000135 (Windows did not find a DLL that it needs)");
    check_text(exit_text(ExitStatus{mismatch, std::nullopt}),
               "exited with code 0xC0000139 (a DLL that it needs is of another version: a function in it is missing)");
}

TEST_CASE(run_can_recorder_bounded_rings_drop_oldest_and_separate_consumers)
{
    using namespace vehicle_sil::runner::detail;
    namespace sk = SilKit::Services::Can;

    auto ring = std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN_A", "CAN_B"});
    RunCanRecorder rec;
    rec.initialize_for_test({"CAN_A", "CAN_B"}, RunCanRecorder::TapOptions{.live = true, .ring_log = ring});
    CHECK(rec.tapped());
    CHECK(!rec.ring_recording());
    CHECK(!rec.live_recording());

    rec.ring_begins(/*gated=*/false);
    rec.live_begins();
    CHECK(rec.ring_recording());
    CHECK(rec.live_recording());

    // Untimed frames (timestamp < 0) are counted independently per consumer and per network.
    sk::CanFrameEvent untimed{};
    untimed.timestamp = std::chrono::nanoseconds{-1};
    rec.feed_for_test(0, untimed);
    rec.feed_for_test(0, untimed);
    rec.feed_for_test(1, untimed);

    // Feed kLiveRingCapacity + 25 = 4121 timed frames alternating on CAN_A (even i) and CAN_B (odd i).
    // Oldest 25 frames (i = 0..24: 13 on CAN_A starting at 0 ms, 12 on CAN_B starting at 1 ms)
    // overflow the 4096-frame live ring, while all 4121 frames fit inside CanRingLog without drops!
    const std::size_t burst = RunCanRecorder::kLiveRingCapacity + 25;
    for (std::size_t i = 0; i < burst; ++i)
    {
        sk::CanFrameEvent ev{};
        ev.timestamp = std::chrono::milliseconds(static_cast<std::int64_t>(i));
        ev.frame.canId = static_cast<std::uint32_t>(0x100u + (i & 0xFFu));
        ev.frame.dlc = 2;
        const std::array<std::uint8_t, 2> payload{static_cast<std::uint8_t>((i >> 8) & 0xFFu),
                                                  static_cast<std::uint8_t>(i & 0xFFu)};
        ev.frame.dataField = SilKit::Util::Span<const std::uint8_t>(payload.data(), payload.size());
        rec.feed_for_test(static_cast<std::uint16_t>(i % 2), ev);
    }

    // Drain live ring in 512-frame chunks: 8 chunks of 512 = 4096 newest frames (i = 25..4120).
    std::vector<CapturedCanFrame> liveAll;
    RunCanRecorder::Taken firstChunk;
    for (std::size_t chunk = 0; chunk < 9; ++chunk)
    {
        const RunCanRecorder::Taken part = rec.take_live(512);
        if (chunk == 0)
        {
            CHECK_EQ(part.frames.size(), std::size_t{512});
            CHECK((part.queue_dropped == std::vector<std::uint64_t>{13, 12}));
            CHECK(part.queue_dropped_from[0] == std::optional<SimTime>(SimTime{0ms}));
            CHECK(part.queue_dropped_from[1] == std::optional<SimTime>(SimTime{1ms}));
            CHECK((part.untimed_dropped == std::vector<std::uint64_t>{2, 1}));
            firstChunk = part;
        }
        else if (chunk < 8)
        {
            CHECK_EQ(part.frames.size(), std::size_t{512});
            CHECK((part.queue_dropped == std::vector<std::uint64_t>{0, 0}));
            CHECK((part.untimed_dropped == std::vector<std::uint64_t>{0, 0}));
        }
        else
        {
            CHECK(part.empty());
        }
        liveAll.insert(liveAll.end(), part.frames.begin(), part.frames.end());
    }
    CHECK_EQ(liveAll.size(), RunCanRecorder::kLiveRingCapacity);
    CHECK(liveAll.front().at == SimTime{25ms});
    CHECK_EQ(liveAll.front().seq, std::uint64_t{26});
    CHECK(liveAll.back().at == SimTime{std::chrono::milliseconds(static_cast<std::int64_t>(burst - 1))});
    CHECK_EQ(liveAll.back().seq, static_cast<std::uint64_t>(burst));

    // CanRingLog remained completely unaffected by live draining and had zero drops!
    const auto sum1 = ring->summary();
    CHECK_EQ(sum1.retention.total_frames, static_cast<std::uint64_t>(burst));
    CHECK_EQ(sum1.retention.retained_frames, static_cast<std::uint64_t>(burst));
    CHECK_EQ(sum1.retention.dropped_frames, std::uint64_t{0});
    CHECK_EQ(sum1.retention.untimed_dropped, std::uint64_t{3});

    // End live consumer: CanRingLog stays active and continues capturing frames independently.
    rec.live_ends();
    CHECK(!rec.live_recording());
    CHECK(rec.ring_recording());

    for (std::size_t i = 0; i < 5; ++i)
    {
        sk::CanFrameEvent ev{};
        ev.timestamp = std::chrono::milliseconds(static_cast<std::int64_t>(burst + i));
        ev.frame.canId = 0x222u;
        ev.frame.dlc = 0;
        rec.feed_for_test(0, ev);
    }
    CHECK(rec.take_live().empty());
    CHECK_EQ(ring->summary().retention.total_frames, static_cast<std::uint64_t>(burst + 5));

    rec.ring_ends();
    CHECK(!rec.ring_recording());
    CHECK(!rec.recording());

    // Fold queue_dropped into TimelineRecord and verify CanDrop::dropped & dropped_from / dropped_before.
    scenario::TimelineRecord record(std::span<const scenario::RecordedVariable>{});
    record.enable_can();
    for (std::size_t n = 0; n < firstChunk.queue_dropped.size(); ++n)
    {
        record.note_can_dropped(rec.network_name(static_cast<std::uint16_t>(n)), firstChunk.queue_dropped[n],
                                firstChunk.queue_dropped_from[n]);
    }
    record.can_frame("CAN_A", liveAll.front().at, liveAll.front().id, false, false, false, 0, {});
    record.close(SimTime{5000ms});
    CHECK_EQ(record.dropped_can(), std::uint64_t{25});
    CHECK_EQ(record.can_dropped().size(), std::size_t{2});
    CHECK(record.can_dropped()[0].network == "CAN_A");
    CHECK_EQ(record.can_dropped()[0].dropped, std::uint64_t{13});
    CHECK(record.can_dropped()[0].dropped_from == std::optional<SimTime>(SimTime{0ms}));
    CHECK(record.can_dropped()[0].dropped_before == std::optional<SimTime>(SimTime{25ms}));
    CHECK(record.can_dropped()[1].network == "CAN_B");
    CHECK_EQ(record.can_dropped()[1].dropped, std::uint64_t{12});
    CHECK(record.can_dropped()[1].dropped_from == std::optional<SimTime>(SimTime{1ms}));
    CHECK(!record.can_dropped()[1].dropped_before.has_value());
}

TEST_CASE(run_can_recorder_ring_gating_prevents_boundary_eviction_and_handover_flushes)
{
    using namespace vehicle_sil::runner::detail;
    namespace sk = SilKit::Services::Can;

    const auto make_ev = [](std::int64_t ms, std::uint32_t id) {
        sk::CanFrameEvent ev{};
        ev.timestamp = std::chrono::milliseconds(ms);
        ev.frame.canId = id;
        ev.frame.dlc = 8;
        static constexpr std::array<std::uint8_t, 8> kData{1, 2, 3, 4, 5, 6, 7, 8};
        ev.frame.dataField = SilKit::Util::Span<const std::uint8_t>(kData.data(), kData.size());
        return ev;
    };

    // 1. Non-handover scenario end: staged frames at t >= 80 ms must NEVER enter CanRingLog or evict < 80 ms chunks.
    {
        can_log::CanRingOptions opts;
        opts.max_bytes = 2048;
        opts.chunk_target_bytes = 512;
        auto ring = std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN0"}, opts);

        RunCanRecorder rec;
        rec.initialize_for_test({"CAN0"}, CanTapOptions{.live = true, .ring_log = ring});
        rec.ring_begins(/*gated=*/true);
        rec.live_begins();

        for (int i = 0; i < 40; ++i)
        {
            rec.feed_for_test(0, make_ev(i, 0x100u));
        }
        // Still gated before flush_ring_before: nothing in ring_log or live yet.
        CHECK_EQ(ring->summary().retention.total_frames, std::uint64_t{0});
        CHECK(rec.take_live().empty());

        rec.flush_ring_before(SimTime{80ms});
        const auto before_burst = ring->summary().retention;
        CHECK_EQ(before_burst.total_frames, std::uint64_t{40});
        CHECK_EQ(before_burst.retained_frames, std::uint64_t{40});
        CHECK_EQ(before_burst.dropped_frames, std::uint64_t{0});
        const RunCanRecorder::Taken live1 = rec.take_live();
        CHECK_EQ(live1.frames.size(), std::size_t{40});
        CHECK_EQ(live1.frames.front().seq, std::uint64_t{1});
        CHECK_EQ(live1.frames.back().seq, std::uint64_t{40});

        // Concurrent ECU burst at t == 80 ms (>= over_at_ms) large enough to evict the entire 2 KiB ring if appended!
        for (int i = 0; i < 200; ++i)
        {
            rec.feed_for_test(0, make_ev(80, 0x200u));
        }
        // Flush before 80 ms leaves all 80 ms frames staged; ring_ends() discards them cleanly.
        rec.flush_ring_before(SimTime{80ms});
        rec.ring_ends();

        // C10: Post-ring_ends() shutdown frames (both timed and untimed) must NOT leak into live
        // with seq == 0 while state.live remains active for RunWatch::finish_live_can() drain!
        rec.feed_for_test(0, make_ev(81, 0x300u));
        sk::CanFrameEvent untimedEv{};
        untimedEv.timestamp = std::chrono::nanoseconds{-1};
        untimedEv.frame.canId = 0x301u;
        rec.feed_for_test(0, untimedEv);

        const auto after_end = ring->summary().retention;
        CHECK_EQ(after_end.total_frames, std::uint64_t{40});
        CHECK_EQ(after_end.retained_frames, std::uint64_t{40});
        CHECK_EQ(after_end.dropped_frames, std::uint64_t{0});
        CHECK_EQ(after_end.untimed_dropped, std::uint64_t{0});
        const RunCanRecorder::Taken post_end_live = rec.take_live_and_end();
        CHECK(post_end_live.empty());
    }

    // 1b. C10: Valid seq >= 1 frames buffered in live BEFORE ring_ends() are still drained by take_live_and_end(),
    //     while frames arriving AFTER ring_ends() are ignored (zero seq == 0 frames).
    {
        auto ring = std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN0"});
        RunCanRecorder rec;
        rec.initialize_for_test({"CAN0"}, CanTapOptions{.live = true, .ring_log = ring});
        rec.ring_begins(/*gated=*/true);
        rec.live_begins();

        rec.feed_for_test(0, make_ev(10, 0x101u));
        rec.feed_for_test(0, make_ev(20, 0x102u));
        rec.flush_ring_before(SimTime{30ms});
        rec.ring_ends();
        // Post-ring_ends() shutdown burst while live is still open for final drain:
        rec.feed_for_test(0, make_ev(31, 0x201u));
        rec.feed_for_test(0, make_ev(32, 0x202u));

        const RunCanRecorder::Taken drained = rec.take_live_and_end();
        CHECK_EQ(drained.frames.size(), std::size_t{2});
        CHECK_EQ(drained.frames[0].seq, std::uint64_t{1});
        CHECK_EQ(drained.frames[1].seq, std::uint64_t{2});
    }

    // 2. Handover path: release_ring_gating(true) flushes staged t >= 80 ms frames and resumes direct appends.
    {
        auto ring = std::make_shared<can_log::CanRingLog>(std::vector<std::string>{"CAN0"});
        RunCanRecorder rec;
        rec.initialize_for_test({"CAN0"}, CanTapOptions{.live = true, .ring_log = ring});
        rec.ring_begins(/*gated=*/true);
        rec.live_begins();

        rec.feed_for_test(0, make_ev(70, 0x100u));
        rec.feed_for_test(0, make_ev(80, 0x200u));
        rec.flush_ring_before(SimTime{80ms});
        CHECK_EQ(ring->summary().retention.total_frames, std::uint64_t{1});

        rec.release_ring_gating(/*flush_staged=*/true);
        CHECK_EQ(ring->summary().retention.total_frames, std::uint64_t{2});
        rec.feed_for_test(0, make_ev(90, 0x300u)); // direct append now that gating is released
        CHECK_EQ(ring->summary().retention.total_frames, std::uint64_t{3});

        const RunCanRecorder::Taken live = rec.take_live();
        CHECK_EQ(live.frames.size(), std::size_t{3});
        CHECK_EQ(live.frames[0].seq, std::uint64_t{1});
        CHECK_EQ(live.frames[1].seq, std::uint64_t{2});
        CHECK_EQ(live.frames[2].seq, std::uint64_t{3});
    }
}

TEST_CASE(live_can_streams_across_after_scenario_pause_handover_and_reports_no_can_networks)
{
    using namespace vehicle_sil::runner::detail;
    namespace sk = SilKit::Services::Can;

    struct LiveCanEvents final : RunEvents
    {
        std::mutex mu;
        std::vector<std::pair<std::string, std::vector<std::string>>> statuses;
        std::vector<CapturedCanFrame> frames;
        std::uint64_t queue_drops = 0;
        std::uint64_t untimed_drops = 0;

        void can_status(std::string_view state, const std::vector<std::string>& networks) override
        {
            const std::lock_guard lock(mu);
            statuses.emplace_back(std::string(state), networks);
        }
        void can_batch(const std::vector<std::string>&, std::span<const CapturedCanFrame> batch) override
        {
            const std::lock_guard lock(mu);
            frames.insert(frames.end(), batch.begin(), batch.end());
        }
        void can_dropped(const std::vector<std::pair<std::string, std::uint64_t>>& q,
                         const std::vector<std::pair<std::string, std::uint64_t>>& u) override
        {
            const std::lock_guard lock(mu);
            for (const auto& [_, c] : q)
            {
                queue_drops += c;
            }
            for (const auto& [_, c] : u)
            {
                untimed_drops += c;
            }
        }
        void registry(const std::string&) override {}
        void control_server(const std::string&, bool, bool) override {}
        void participant(const std::string&, ParticipantState) override {}
        void participant_not_started(const std::string&, const std::string&) override {}
        void participant_failed(const std::string&, std::string_view, const std::string&) override {}
        void participant_started(const std::string&, long, const std::vector<std::string>&, const std::string&) override {}
        void participant_ended(const std::string&, const ExitStatus&) override {}
        void participant_manual(const std::string&, const std::vector<std::string>&, const std::string&,
                                const std::string&, const std::vector<std::pair<std::string, std::string>>&) override
        {
        }
        void control_link(const std::string&, std::string_view, std::optional<std::size_t>, std::optional<int>) override {}
        void scenario_step(const ScenarioStepRun&) override {}
        void log(const std::string&, const std::string&) override {}
        void outside(const std::string&, std::uint64_t, std::uint64_t) override {}
        void finding(const std::string&, const Finding&) override {}
        void time(const TimeEvent&) override {}
        std::size_t waiting_events() const override { return 0; }
    };

    // 1. No CAN networks + live_can: emits can_status("no_can_networks", {}) and NO "ended".
    {
        CheckReport check;
        check.file = "sim.yaml";
        check.config.emplace();
        ParticipantConfig member;
        member.name = "Member";
        member.manual = true;
        member.describe = false;
        check.config->participants.push_back(member);
        check.participants.emplace_back();

        RunChoices choices;
        choices.live_can = true;
        choices.stop_at_ms = 20;
        RunPlan plan = plan_run(check, nullptr, ".", choices);

        LiveCanEvents events;
        RunObservers observers;
        StopRequests stops;
        RunControls controls(stops);
        controls.set_time_lock({});
        RunContext ctx{plan.config(), plan.check, plan, observers, &events, nullptr, controls, controls.time()};
        RunOutcome outcome = planned_outcome(plan);
        RunOutput output(ctx);
        RunControl control(ctx, output);
        RunSamples samples({"Member"}, TrafficPlan{});
        RunCanRecorder can_recorder;
        RunParticipants participants(ctx, output, outcome, plan.base);
        RunFaultSimulator fault_sim(ctx, output);
        RunNotes notes(ctx, participants);
        RunScenario scenario(ctx, output, control, samples, can_recorder);
        RunRecorder recorder(ctx, control, samples, can_recorder);
        RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, participants, fault_sim, outcome);
        RunWatch watch(ctx, output, notes, samples, scenario, recorder, can_recorder, start, participants, fault_sim, outcome);

        vehicle_sil::unit::InProcessRegistry registry;
        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = registry.uri;
        ctrlOpts.required_participants = {"Member"};
        ctrlOpts.time_control = TimeControlOptions{.step = 10ms};
        ctrlOpts.stop_at = 20ms;
        SimulationController controller(ctrlOpts);
        control_silkit::HubTransport transport(control.hub(), controller.runtime());
        controller.set_start_window([&](const StartWindow& w) { start.window(transport, controller, w); });
        attach_controller(controls.time(), controller, 10, std::nullopt);

        ParticipantRuntime peer(
            vehicle_sil::unit::coordinated_options("Member", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
        peer.set_step_handler([](SimTime, SimDuration) {});

        std::thread joiner([&] { peer.start(vehicle_sil::test::scaled_timeout(30s)); });
        CHECK(start.wait_for_start(controller, transport));
        joiner.join();
        const RunWatch::Watched over = watch.watch(controller);
        static_cast<void>(watch.settle(controller, over));
        peer.stop("done");

        CHECK_EQ(events.statuses.size(), std::size_t{1});
        CHECK(events.statuses[0].first == "no_can_networks");
        CHECK(events.statuses[0].second.empty());
        CHECK(events.frames.empty());
    }

    // 2. Simultaneous timeline + live_can across after_scenario: pause handover:
    //    timeline stops at 50 ms while live_can keeps streaming post-handover CAN frames!
    {
        CheckReport check;
        check.file = "sim.yaml";
        check.config.emplace();
        ParticipantConfig member;
        member.name = "Member";
        member.manual = true;
        member.describe = false;
        check.config->participants.push_back(member);
        check.participants.emplace_back();
        NetworkConfig canNet;
        canNet.name = "CAN_HO";
        canNet.kind = NetworkKind::Can;
        check.config->networks.push_back(canNet);
        check.checked_after_scenario = AfterScenario::Pause;

        Scenario read;
        read.end_ms = 50;
        scenario::ScenarioCheck scCheck;
        scCheck.file = "s.yaml";
        scCheck.end_ms = 50;
        scCheck.scenario = read;

        RunChoices choices;
        choices.timeline = "handover.json";
        choices.record_can = true;
        choices.live_can = true;
        choices.after_scenario = AfterScenario::Pause;
        RunLimits limits;
        limits.poll = 10ms;
        RunPlan plan = plan_run(check, &scCheck, ".", choices, limits);

        LiveCanEvents events;
        RunObservers observers;
        StopRequests stops;
        std::mutex stateMu;
        std::condition_variable stateCv;
        bool handedOver = false;
        RunControls::Observers ctrlObs;
        ctrlObs.on_state = [&](const RunState& s) {
            if (s.handed_over && s.paused)
            {
                const std::lock_guard lock(stateMu);
                handedOver = true;
                stateCv.notify_all();
            }
        };
        RunControls controls(stops, /*start_paused=*/false, std::move(ctrlObs), /*scenario=*/true);
        controls.set_control_server(true);
        controls.set_time_lock({});

        RunContext ctx{plan.config(), plan.check, plan, observers, &events, &read, controls, controls.time()};
        RunOutcome outcome = planned_outcome(plan);
        RunOutput output(ctx);
        RunControl control(ctx, output);
        RunSamples samples({"Member"}, TrafficPlan{});
        RunCanRecorder can_recorder;
        RunParticipants participants(ctx, output, outcome, plan.base);
        RunFaultSimulator fault_sim(ctx, output);
        RunNotes notes(ctx, participants);
        RunScenario scenario(ctx, output, control, samples, can_recorder);
        RunRecorder recorder(ctx, control, samples, can_recorder);
        RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, participants, fault_sim, outcome);
        RunWatch watch(ctx, output, notes, samples, scenario, recorder, can_recorder, start, participants, fault_sim, outcome);

        vehicle_sil::unit::InProcessRegistry registry;
        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = registry.uri;
        ctrlOpts.required_participants = {"Member"};
        ctrlOpts.time_control = TimeControlOptions{.step = 10ms, .speed = std::nullopt};
        SimulationController controller(ctrlOpts);
        control_silkit::HubTransport transport(control.hub(), controller.runtime());

        auto ring = std::make_shared<can_log::CanRingLog>(plan.can_networks);
        can_recorder.tap(controller.runtime(), plan.can_networks,
                         RunCanRecorder::TapOptions{.live = true, .ring_log = ring});
        scenario.prepare(10ms);
        controller.guard_from(SimTime{});
        controller.set_start_window([&](const StartWindow& w) { start.window(transport, controller, w); });
        attach_controller(controls.time(), controller, 10, std::nullopt);

        ParticipantRuntime peer(
            vehicle_sil::unit::coordinated_options("Member", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
        auto* peerCan = peer.participant().CreateCanController("CAN", "CAN_HO");
        peer.add_communication_ready_handler([peerCan] { peerCan->Start(); });
        peer.set_step_handler([peerCan](SimTime now, SimDuration) {
            const auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(now.time_since_epoch()).count();
            const std::array<std::uint8_t, 2> payload{static_cast<std::uint8_t>(ms & 0xFF), 0x5A};
            sk::CanFrame frame{};
            frame.canId = 0x18FEF100u;
            frame.flags = static_cast<sk::CanFrameFlagMask>(sk::CanFrameFlag::Ide);
            frame.dlc = 2;
            frame.dataField = SilKit::Util::Span<const std::uint8_t>(payload.data(), payload.size());
            peerCan->SendFrame(frame);
        });

        std::thread joiner([&] { peer.start(vehicle_sil::test::scaled_timeout(30s)); });
        CHECK(start.wait_for_start(controller, transport));
        joiner.join();
        scenario.start(controller, outcome);

        std::thread driver([&] {
            {
                std::unique_lock lock(stateMu);
                static_cast<void>(stateCv.wait_for(lock, vehicle_sil::test::scaled_timeout(20s), [&] { return handedOver; }));
            }
            static_cast<void>(controller.wait_until_paused(vehicle_sil::test::scaled_timeout(10s)));
            // At handover: scenario timeline preview is frozen, while CanRingLog & live stay active!
            CHECK(can_recorder.ring_recording());
            CHECK(can_recorder.live_recording());

            // Step 50 ms manually (50..90 ms steps execute, reaching paused at 100 ms).
            Command stepCmd;
            stepCmd.name = "step";
            stepCmd.ms = 50;
            stepCmd.accepted = true;
            CHECK(controls.time().apply(stepCmd, "stdin").accepted);
            const auto deadline = std::chrono::steady_clock::now() + vehicle_sil::test::scaled_timeout(10s);
            while (std::chrono::steady_clock::now() < deadline)
            {
                const TimeState ts = controller.time_state();
                if (ts.paused && ts.now >= SimTime{100ms})
                {
                    break;
                }
                std::this_thread::sleep_for(10ms);
            }
            // Wait until RunWatch::watch() drains post-handover frames (50..90 ms) live while still paused!
            bool drainedWhilePaused = false;
            const auto drainDeadline = std::chrono::steady_clock::now() + vehicle_sil::test::scaled_timeout(5s);
            while (std::chrono::steady_clock::now() < drainDeadline)
            {
                {
                    const std::lock_guard lock(events.mu);
                    if (events.frames.size() >= 10 && events.frames.back().at >= SimTime{90ms})
                    {
                        drainedWhilePaused = true;
                        break;
                    }
                }
                std::this_thread::sleep_for(10ms);
            }
            CHECK(drainedWhilePaused);
            stops.request(vehicle_sil::runner::stop_source::kStopCommand);
            controls.publish();
        });

        const RunWatch::Watched over = watch.watch(controller);
        static_cast<void>(watch.settle(controller, over));
        driver.join();
        peer.stop("done");
        can_recorder.untap();

        CHECK_EQ(events.statuses.size(), std::size_t{2});
        CHECK(events.statuses[0].first == "recording");
        CHECK((events.statuses[0].second == std::vector<std::string>{"CAN_HO"}));
        CHECK(events.statuses[1].first == "ended");
        CHECK((events.statuses[1].second == std::vector<std::string>{"CAN_HO"}));

        // Timeline stopped strictly before 50 ms (frames at 0, 10, 20, 30, 40 ms = 5 frames).
        CHECK(scenario.can_handover());
        CHECK(outcome.scenario.timeline_record != nullptr);
        CHECK_EQ(outcome.scenario.timeline_record->can_frames().size(), std::size_t{5});
        for (const auto& f : outcome.scenario.timeline_record->can_frames())
        {
            CHECK(f.at < SimTime{50ms});
        }

        // Live CAN received BOTH pre-handover (0..40 ms) AND post-handover (50..90 ms, plus optional 100 ms stop step) frames!
        CHECK(events.frames.size() >= std::size_t{10});
        CHECK_EQ(events.frames.front().seq, std::uint64_t{1});
        CHECK(events.frames.front().at == SimTime{0ms});
        CHECK(events.frames.back().at >= SimTime{90ms});
        CHECK_EQ(events.queue_drops, std::uint64_t{0});
        CHECK_EQ(events.untimed_drops, std::uint64_t{0});
    }
}

namespace {

/// Minimal autonomous SIL Kit control wire agent for HubTransport StartCatalog tests:
/// controls Hello, Ready (delayed / suppressed), stale Ready, version mismatch, and final step.
struct RawWireAgent
{
    static constexpr const char* kMediaType = "application/vnd.vehicle-sil.control";
    static constexpr const char* kHelloTopic = "vehicle_sil.control.hello";
    static constexpr const char* kStepTopic = "vehicle_sil.control.step";
    static constexpr const char* kSubmittedTopic = "vehicle_sil.control.submitted";
    static constexpr const char* kCommandTopic = "vehicle_sil.control.command";

    std::unique_ptr<SilKit::IParticipant> participant;
    SilKit::Services::PubSub::IDataPublisher* hello_pub = nullptr;
    SilKit::Services::PubSub::IDataPublisher* step_pub = nullptr;
    SilKit::Services::PubSub::IDataPublisher* submitted_pub = nullptr;
    std::atomic<bool> answer_probes{false};
    std::atomic<std::uint64_t> active_session{0};
    std::atomic<int> probes_seen{0};

    RawWireAgent(const std::string& silkit_name, const std::string& registry_uri)
    {
        participant = SilKit::CreateParticipant(
            SilKit::Config::ParticipantConfigurationFromString(vehicle_sil::default_participant_configuration(registry_uri)),
            silkit_name, registry_uri);
        hello_pub = participant->CreateDataPublisher(kHelloTopic, {kHelloTopic, kMediaType}, 1);
        step_pub = participant->CreateDataPublisher(kStepTopic, {kStepTopic, kMediaType}, 0);
        submitted_pub = participant->CreateDataPublisher(kSubmittedTopic, {kSubmittedTopic, kMediaType}, 0);
        participant->CreateDataSubscriber(
            kCommandTopic, {kCommandTopic, kMediaType},
            [this](SilKit::Services::PubSub::IDataSubscriber*, const SilKit::Services::PubSub::DataMessageEvent& ev) {
                const auto msg = vehicle_sil::control::wire::addressed({ev.data.data(), ev.data.size()});
                if (!msg || msg->kind != vehicle_sil::control::wire::Kind::Probe)
                {
                    return;
                }
                if (msg->session == active_session.load(std::memory_order_acquire))
                {
                    probes_seen.fetch_add(1, std::memory_order_acq_rel);
                    if (answer_probes.load(std::memory_order_acquire))
                    {
                        send_ready(msg->session);
                    }
                }
            });
    }

    void send_hello(const std::string& participant_name, std::uint64_t session,
                    std::optional<std::uint16_t> override_version = std::nullopt)
    {
        active_session.store(session, std::memory_order_release);
        vehicle_sil::control::wire::Hello h;
        h.participant = participant_name;
        h.session = session;
        vehicle_sil::control::VariableInfo v;
        v.name = "v";
        v.type = vehicle_sil::control::ValueType::Real;
        v.causality = vehicle_sil::control::Causality::Input;
        h.schema = {std::move(v)};
        vehicle_sil::control::wire::Bytes bytes;
        std::string err;
        CHECK(vehicle_sil::control::wire::encode_hello(h, bytes, err));
        if (override_version)
        {
            bytes[4] = static_cast<std::uint8_t>(*override_version);
            bytes.push_back(0x55);
        }
        hello_pub->Publish({bytes.data(), bytes.size()});
    }

    void send_ready(std::uint64_t session)
    {
        vehicle_sil::control::wire::Bytes bytes;
        vehicle_sil::control::wire::encode_session(vehicle_sil::control::wire::Kind::Ready, session, bytes);
        submitted_pub->Publish({bytes.data(), bytes.size()});
    }

    void send_final(std::uint64_t session)
    {
        vehicle_sil::control::wire::Bytes bytes;
        vehicle_sil::control::wire::encode_step(
            session, SimTime{}, true, {}, {}, nullptr, nullptr, vehicle_sil::control::wire::kMaxMessageBytes, bytes,
            [this](const vehicle_sil::control::wire::Bytes& msg) { step_pub->Publish({msg.data(), msg.size()}); });
    }
};

} // namespace

TEST_CASE(start_catalog_hub_transport_freeze_delayed_suppressed_reconnect_and_map_problems)
{
    vehicle_sil::unit::InProcessRegistry registry;
    control::Hub hub;
    // Unfit variable map on BadMap -> map_problems -> catalog-invalid even after Ready.
    control::VariableMap bad_map;
    control::VariableMapping mv;
    mv.name = "mapped_x";
    mv.from = "nonexistent_var";
    bad_map.push_back(mv);
    hub.set_variable_map("BadMap", bad_map);

    SimulationControllerOptions ctrlOpts;
    ctrlOpts.registry_uri = registry.uri;
    ctrlOpts.required_participants = {"Dummy"};
    ctrlOpts.time_control = TimeControlOptions{.step = 10ms};
    SimulationController controller(ctrlOpts);
    control_silkit::HubTransport transport(hub, controller.runtime());

    RawWireAgent quiet("QuietAgent", registry.uri);
    RawWireAgent old_wire("OldWireAgent", registry.uri);
    RawWireAgent bad_agent("BadMapAgent", registry.uri);
    RawWireAgent ended_agent("EndedAgent", registry.uri);
    RawWireAgent reconn_agent("ReconnAgent", registry.uri);
    RawWireAgent slow_agent("SlowAgent", registry.uri);

    // 1. Suppressed Ready (Hello-only) -> deadline -> "not-confirmed" with connection == 0.
    quiet.answer_probes.store(false, std::memory_order_release);
    quiet.send_hello("Quiet", 101);
    CHECK(vehicle_sil::unit::eventually([&] { return hub.peers().size() == 1; }, 20s));
    {
        const auto rep = transport.wait_for_hellos({"Quiet", "Absent"}, std::chrono::steady_clock::now() + 150ms);
        CHECK(rep.connected.empty());
        CHECK((rep.missing == std::vector<std::string>{"Quiet", "Absent"}));
        CHECK_EQ(rep.catalog.rows.size(), std::size_t{2});
        CHECK(rep.catalog.rows[0].peer == "Quiet");
        CHECK_EQ(rep.catalog.rows[0].connection, control::ConnectionId{0});
        CHECK(rep.catalog.rows[0].reason == "not-confirmed");
        CHECK(rep.catalog.rows[1].peer == "Absent");
        CHECK_EQ(rep.catalog.rows[1].connection, control::ConnectionId{0});
        CHECK(rep.catalog.rows[1].reason == "missing");
    }

    // 2. Cancelled wait marks still-missing / not-confirmed rows as "cancelled".
    {
        const auto rep = transport.wait_for_hellos({"Quiet", "Absent"}, std::chrono::steady_clock::now() + 5s,
                                                   [] { return true; });
        CHECK(rep.cancelled);
        CHECK_EQ(rep.catalog.rows.size(), std::size_t{2});
        CHECK_EQ(rep.catalog.rows[0].connection, control::ConnectionId{0});
        CHECK(rep.catalog.rows[0].reason == "cancelled");
        CHECK_EQ(rep.catalog.rows[1].connection, control::ConnectionId{0});
        CHECK(rep.catalog.rows[1].reason == "cancelled");
    }

    // 3. Delayed Ready: answers Probe while wait_for_hellos is waiting -> freezes exact non-zero ConnectionId.
    {
        std::thread releaser([&] {
            std::this_thread::sleep_for(40ms);
            quiet.answer_probes.store(true, std::memory_order_release);
            quiet.send_ready(101);
        });
        const auto rep = transport.wait_for_hellos({"Quiet"}, std::chrono::steady_clock::now() + vehicle_sil::test::scaled_timeout(15s));
        releaser.join();
        CHECK((rep.connected == std::vector<std::string>{"Quiet"}));
        CHECK_EQ(rep.catalog.rows.size(), std::size_t{1});
        CHECK(rep.catalog.rows[0].connection != 0);
        CHECK(rep.catalog.rows[0].reason.empty());
        const auto peer_it = std::find_if(rep.links.begin(), rep.links.end(),
                                          [](const control_silkit::LinkInfo& l) { return l.participant == "Quiet"; });
        CHECK(peer_it != rep.links.end() && peer_it->ready && peer_it->connection_id == rep.catalog.rows[0].connection);
    }

    // 4. Incompatible version, ended agent, and map_problems -> canonical failure reasons.
    old_wire.send_hello("OldWire", 201, static_cast<std::uint16_t>(control::wire::kVersion - 1));
    bad_agent.answer_probes.store(true, std::memory_order_release);
    bad_agent.send_hello("BadMap", 301);
    ended_agent.answer_probes.store(true, std::memory_order_release);
    ended_agent.send_hello("Ended", 401);
    CHECK(vehicle_sil::unit::eventually(
        [&] {
            const auto ls = transport.links();
            bool has_old = false;
            bool has_bad = false;
            bool has_ended_conn = false;
            for (const auto& l : ls)
            {
                if (l.participant == "OldWire" && l.state == control_silkit::LinkState::VersionMismatch) has_old = true;
                if (l.participant == "BadMap" && l.ready) has_bad = true;
                if (l.participant == "Ended" && l.ready) has_ended_conn = true;
            }
            return has_old && has_bad && has_ended_conn;
        },
        20s));
    ended_agent.send_final(401);
    CHECK(vehicle_sil::unit::eventually(
        [&] {
            for (const auto& l : transport.links())
            {
                if (l.participant == "Ended" && l.state == control_silkit::LinkState::Ended) return true;
            }
            return false;
        },
        20s));
    {
        const auto rep = transport.wait_for_hellos({"OldWire", "Ended", "BadMap"},
                                                   std::chrono::steady_clock::now() + vehicle_sil::test::scaled_timeout(15s));
        CHECK((rep.mismatched == std::vector<std::string>{"OldWire"}));
        CHECK((rep.ended == std::vector<std::string>{"Ended"}));
        CHECK((rep.connected == std::vector<std::string>{"BadMap"}));
        CHECK_EQ(rep.catalog.rows.size(), std::size_t{3});
        CHECK(rep.catalog.rows[0].peer == "OldWire");
        CHECK_EQ(rep.catalog.rows[0].connection, control::ConnectionId{0});
        CHECK(rep.catalog.rows[0].reason == "incompatible");
        CHECK(rep.catalog.rows[1].peer == "Ended");
        CHECK_EQ(rep.catalog.rows[1].connection, control::ConnectionId{0});
        CHECK(rep.catalog.rows[1].reason == "ended");
        CHECK(rep.catalog.rows[2].peer == "BadMap");
        CHECK_EQ(rep.catalog.rows[2].connection, control::ConnectionId{0});
        CHECK(rep.catalog.rows[2].reason == "catalog-invalid");
    }

    // 5. Reconnect BEFORE freeze: stale Ready from old session is ignored; freezes NEW ConnectionId.
    //    Reconnect AFTER freeze: frozen catalog & links keep the confirmed ConnectionId (never patched!).
    reconn_agent.answer_probes.store(true, std::memory_order_release);
    reconn_agent.send_hello("Reconn", 501);
    CHECK(vehicle_sil::unit::eventually(
        [&] {
            for (const auto& l : transport.links())
            {
                if (l.participant == "Reconn" && l.ready) return true;
            }
            return false;
        },
        20s));
    control::ConnectionId conn1 = 0;
    for (const auto& l : transport.links())
    {
        if (l.participant == "Reconn") conn1 = l.connection_id;
    }
    CHECK(conn1 != 0);

    // Replace Reconn with session 502 (suppressing Ready first), while Slow has not yet connected.
    reconn_agent.answer_probes.store(false, std::memory_order_release);
    reconn_agent.send_hello("Reconn", 502);
    CHECK(vehicle_sil::unit::eventually(
        [&] {
            for (const auto& l : transport.links())
            {
                if (l.participant == "Reconn" && l.connection_id != conn1 && !l.ready) return true;
            }
            return false;
        },
        20s));
    // Stale Ready for session 501 must NOT mark session 502 ready!
    reconn_agent.send_ready(501);
    {
        const auto not_ready_yet = transport.wait_for_hellos({"Reconn"}, std::chrono::steady_clock::now() + 100ms);
        CHECK(not_ready_yet.connected.empty());
        CHECK_EQ(not_ready_yet.catalog.rows[0].connection, control::ConnectionId{0});
        CHECK(not_ready_yet.catalog.rows[0].reason == "not-confirmed");
    }

    // Now allow session 502 and Slow to answer Ready while wait_for_hellos runs.
    std::thread finish_reconn([&] {
        std::this_thread::sleep_for(30ms);
        reconn_agent.answer_probes.store(true, std::memory_order_release);
        reconn_agent.send_ready(502);
        slow_agent.answer_probes.store(true, std::memory_order_release);
        slow_agent.send_hello("Slow", 601);
    });
    const auto frozen = transport.wait_for_hellos({"Reconn", "Slow"},
                                                  std::chrono::steady_clock::now() + vehicle_sil::test::scaled_timeout(15s));
    finish_reconn.join();
    CHECK((frozen.connected == std::vector<std::string>{"Reconn", "Slow"}));
    CHECK_EQ(frozen.catalog.rows.size(), std::size_t{2});
    const control::ConnectionId conn2 = frozen.catalog.rows[0].connection;
    CHECK(conn2 != 0 && conn2 != conn1);
    CHECK(frozen.catalog.rows[0].reason.empty());
    CHECK(frozen.catalog.rows[1].connection != 0);
    CHECK(frozen.catalog.rows[1].reason.empty());

    // Reconnect AFTER freeze -> Hub moves to conn3, but frozen catalog & frozen links stay on conn2!
    reconn_agent.send_hello("Reconn", 503);
    CHECK(vehicle_sil::unit::eventually(
        [&] {
            for (const auto& p : hub.peers())
            {
                if (p.participant == "Reconn" && p.connected && p.connection_id != conn2) return true;
            }
            return false;
        },
        20s));
    CHECK_EQ(frozen.catalog.rows[0].connection, conn2);
    const auto frozen_link = std::find_if(frozen.links.begin(), frozen.links.end(),
                                          [](const control_silkit::LinkInfo& l) { return l.participant == "Reconn"; });
    CHECK(frozen_link != frozen.links.end() && frozen_link->connection_id == conn2);
}

TEST_CASE(start_catalog_run_start_window_publishes_once_before_hold_and_handles_empty_e_abort_and_exit)
{
    using namespace vehicle_sil::runner::detail;

    // 1. Empty E (describe: false) publishes present StartCatalog{rows=[]} BEFORE initial hold completes.
    {
        StartBoundaryDirectory dir;
        CheckReport check;
        check.file = "sim.yaml";
        check.config.emplace();
        ParticipantConfig member;
        member.name = "Plain";
        member.manual = true;
        member.describe = false;
        check.config->participants.push_back(member);
        check.participants.emplace_back();

        RunChoices choices;
        choices.start_paused = true;
        RunPlan plan = plan_run(check, nullptr, dir.path, choices);
        plan.control_server = true;
        plan.holds_before_start = true;
        RunObservers observers;
        StopRequests stops;
        RunControls controls(stops);
        controls.set_time_lock({});
        RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
        RunOutcome outcome = planned_outcome(plan);
        RunOutput output(ctx);
        RunControl control(ctx, output);
        RunSamples samples({}, {});
        RunCanRecorder can_recorder;
        RunParticipants participants(ctx, output, outcome, plan.base);
        RunFaultSimulator fault_sim(ctx, output);
        RunNotes notes(ctx, participants);
        RunScenario scenario(ctx, output, control, samples, can_recorder);
        RunRecorder recorder(ctx, control, samples, can_recorder);
        RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, participants, fault_sim, outcome);

        auto sub = control.hub().subscribe({.values = false, .events = false, .operations = false, .start_catalog = true});
        CHECK(sub->poll(0, 0ms).empty());

        vehicle_sil::unit::InProcessRegistry registry;
        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = registry.uri;
        ctrlOpts.required_participants = {"Plain"};
        ctrlOpts.time_control = TimeControlOptions{.step = 10ms};
        ctrlOpts.stop_at = 20ms;
        SimulationController controller(ctrlOpts);
        control_silkit::HubTransport transport(control.hub(), controller.runtime());
        controller.set_start_window([&](const StartWindow& w) { start.window(transport, controller, w); });
        attach_controller(controls.time(), controller, 10, std::nullopt);
        {
            Command pause_cmd;
            pause_cmd.name = "pause";
            CHECK(controls.time().apply(pause_cmd, "api").accepted);
        }

        ParticipantRuntime peer(
            vehicle_sil::unit::coordinated_options("Plain", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
        peer.set_step_handler([](SimTime, SimDuration) {});

        std::atomic<bool> saw_empty_catalog_before_release{false};
        std::thread joiner([&] { peer.start(vehicle_sil::test::scaled_timeout(30s)); });
        std::thread observer([&] {
            // Wait until initial holding is active; StartCatalog MUST already be published & delivered.
            if (vehicle_sil::unit::eventually([&] { return controls.state().holding; }, 20s))
            {
                const auto updates = sub->poll(0, vehicle_sil::test::scaled_timeout(5s));
                for (const auto& u : updates)
                {
                    if (const auto* sc = std::get_if<control::StartCatalogUpdate>(&u))
                    {
                        if (sc->catalog != nullptr && sc->catalog->rows.empty())
                        {
                            saw_empty_catalog_before_release.store(true, std::memory_order_release);
                        }
                    }
                }
                Command resume_cmd;
                resume_cmd.name = "resume";
                static_cast<void>(controls.time().apply(resume_cmd, "api"));
            }
        });

        CHECK(start.wait_for_start(controller, transport));
        observer.join();
        joiner.join();
        CHECK(saw_empty_catalog_before_release.load(std::memory_order_acquire));
        CHECK(control.hub().start_catalog() != nullptr);
        CHECK(control.hub().start_catalog()->rows.empty());
        controller.stop("done");
        peer.stop("done");
    }

    // 2. Startup abort (before_start throws) MUST NOT publish a successful catalog.
    {
        StartBoundaryDirectory dir;
        CheckReport check;
        check.file = "sim.yaml";
        check.config.emplace();
        ParticipantConfig member;
        member.name = "Plain";
        member.manual = true;
        member.describe = false;
        check.config->participants.push_back(member);
        check.participants.emplace_back();

        RunChoices choices;
        RunPlan plan = plan_run(check, nullptr, dir.path, choices);
        plan.control_server = true;
        RunObservers observers;
        observers.before_start = [](const std::shared_ptr<control::Hub>&) { throw std::runtime_error("abort before start"); };
        StopRequests stops;
        RunControls controls(stops);
        controls.set_time_lock({});
        RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
        RunOutcome outcome = planned_outcome(plan);
        RunOutput output(ctx);
        RunControl control(ctx, output);
        RunSamples samples({}, {});
        RunCanRecorder can_recorder;
        RunParticipants participants(ctx, output, outcome, plan.base);
        RunFaultSimulator fault_sim(ctx, output);
        RunNotes notes(ctx, participants);
        RunScenario scenario(ctx, output, control, samples, can_recorder);
        RunRecorder recorder(ctx, control, samples, can_recorder);
        RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, participants, fault_sim, outcome);

        vehicle_sil::unit::InProcessRegistry registry;
        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = registry.uri;
        ctrlOpts.required_participants = {"Plain"};
        ctrlOpts.time_control = TimeControlOptions{.step = 10ms};
        SimulationController controller(ctrlOpts);
        control_silkit::HubTransport transport(control.hub(), controller.runtime());
        controller.set_start_window([&](const StartWindow& w) { start.window(transport, controller, w); });
        attach_controller(controls.time(), controller, 10, std::nullopt);

        ParticipantRuntime peer(
            vehicle_sil::unit::coordinated_options("Plain", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
        peer.set_step_handler([](SimTime, SimDuration) {});

        std::thread joiner([&] {
            try
            {
                peer.start(vehicle_sil::test::scaled_timeout(30s));
            }
            catch (const std::exception&)
            {
            }
        });
        CHECK(!start.wait_for_start(controller, transport));
        CHECK(start.before_start_failed());
        CHECK(control.hub().start_catalog() == nullptr);
        peer.request_stop("done");
        joiner.join();
        peer.stop("done");
    }

    // 3. Required ECU with control: control-connection-only drop during initial hold leaves hold active
    //    (Hub announces connected=false), while required participant exit during initial hold triggers
    //    existing Launcher startup abort (wait_for_start returns false).
    {
        StartBoundaryDirectory dir;
        CheckReport check;
        check.file = "sim.yaml";
        check.config.emplace();
        ParticipantConfig ecuCfg;
        ecuCfg.name = "CtrlEcu";
        ecuCfg.manual = true;
        ecuCfg.describe = true;
        check.config->participants.push_back(ecuCfg);
        ParticipantResult ecuRes;
        ecuRes.status = ParticipantStatus::Described;
        ecuRes.ecu.emplace();
        ecuRes.ecu->description.control = ControlOffer{"silkit", static_cast<int>(control::wire::kVersion)};
        check.participants.push_back(ecuRes);

        RunChoices choices;
        choices.start_paused = true;
        RunPlan plan = plan_run(check, nullptr, dir.path, choices);
        plan.control_server = true;
        plan.holds_before_start = true;
        RunObservers observers;
        StopRequests stops;
        RunControls controls(stops);
        controls.set_time_lock({});
        RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
        RunOutcome outcome = planned_outcome(plan);
        RunOutput output(ctx);
        RunControl control(ctx, output);
        RunSamples samples({}, {});
        RunCanRecorder can_recorder;
        RunParticipants participants(ctx, output, outcome, plan.base);
        RunFaultSimulator fault_sim(ctx, output);
        RunNotes notes(ctx, participants);
        RunScenario scenario(ctx, output, control, samples, can_recorder);
        RunRecorder recorder(ctx, control, samples, can_recorder);
        RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, participants, fault_sim, outcome);

        vehicle_sil::unit::InProcessRegistry registry;
        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = registry.uri;
        ctrlOpts.required_participants = {"CtrlEcu"};
        ctrlOpts.time_control = TimeControlOptions{.step = 10ms};
        SimulationController controller(ctrlOpts);
        control_silkit::HubTransport transport(control.hub(), controller.runtime());
        controller.set_start_window([&](const StartWindow& w) { start.window(transport, controller, w); });
        attach_controller(controls.time(), controller, 10, std::nullopt);
        {
            Command pause_cmd;
            pause_cmd.name = "pause";
            CHECK(controls.time().apply(pause_cmd, "api").accepted);
        }

        auto peer = std::make_unique<ParticipantRuntime>(
            vehicle_sil::unit::coordinated_options("CtrlEcu", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
        peer->set_step_handler([](SimTime, SimDuration) {});
        control::Agent agent;
        double val = 0.0;
        agent.input("p", &val, {.parameter = true});
        auto agent_transport = std::make_unique<control_silkit::AgentTransport>(
            agent, *peer, control_silkit::AgentTransportOptions{.last_word_wait = 500ms});

        std::thread joiner([&] {
            try
            {
                peer->start(vehicle_sil::test::scaled_timeout(30s));
            }
            catch (const std::exception&)
            {
            }
        });
        std::atomic<bool> hold_survived_control_drop{false};
        std::thread killer([&] {
            // Wait for initial holding; StartCatalog must already contain CtrlEcu with non-zero ConnectionId.
            if (!vehicle_sil::unit::eventually([&] { return controls.state().holding; }, 20s))
            {
                return;
            }
            const auto cat = control.hub().start_catalog();
            CHECK(cat != nullptr && cat->rows.size() == 1);
            CHECK(cat->rows[0].peer == "CtrlEcu");
            const auto confirmed_conn = cat->rows[0].connection;
            CHECK(confirmed_conn != 0);
            CHECK(cat->rows[0].reason.empty());

            // Control-connection-only drop: destroy AgentTransport while ParticipantRuntime stays alive.
            agent_transport.reset();
            CHECK(vehicle_sil::unit::eventually(
                [&] {
                    const auto ps = control.hub().peers();
                    return ps.size() == 1 && !ps[0].connected && ps[0].connection_id == confirmed_conn;
                },
                20s));
            // Hold MUST still be active (control-connection-only drop does not abort the launcher).
            std::this_thread::sleep_for(60ms);
            hold_survived_control_drop.store(controls.state().holding, std::memory_order_release);

            // Now simulate required ECU failure/exit during initial hold -> triggers Launcher startup abort!
            peer->report_failure("simulated exit during hold");
        });

        CHECK(!start.wait_for_start(controller, transport));
        killer.join();
        joiner.join();
        peer->stop("done");
        CHECK(hold_survived_control_drop.load(std::memory_order_acquire));
    }
}

TEST_CASE(start_catalog_before_start_error_with_start_paused_never_holds_or_publishes)
{
    using namespace vehicle_sil::runner::detail;

    StartBoundaryDirectory dir;
    CheckReport check;
    check.file = "sim.yaml";
    check.config.emplace();
    ParticipantConfig member;
    member.name = "Plain";
    member.manual = true;
    member.describe = false;
    check.config->participants.push_back(member);
    check.participants.emplace_back();

    RunChoices choices;
    choices.start_paused = true;
    RunPlan plan = plan_run(check, nullptr, dir.path, choices);
    plan.control_server = true;
    plan.holds_before_start = true;
    RunObservers observers;
    observers.before_start = [](const std::shared_ptr<control::Hub>&) {
        throw std::runtime_error("abort before start while paused");
    };
    StopRequests stops;
    std::atomic<bool> saw_holding{false};
    RunControls::Observers ctrl_obs;
    ctrl_obs.on_state = [&](const RunState& s) {
        if (s.holding)
        {
            saw_holding.store(true, std::memory_order_release);
        }
    };
    RunControls controls(stops, /*start_paused=*/true, std::move(ctrl_obs), /*scenario=*/false);
    controls.set_control_server(true);
    controls.set_time_lock({});
    RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
    RunOutcome outcome = planned_outcome(plan);
    RunOutput output(ctx);
    RunControl control(ctx, output);
    RunSamples samples({}, {});
    RunCanRecorder can_recorder;
    RunParticipants participants(ctx, output, outcome, plan.base);
    RunFaultSimulator fault_sim(ctx, output);
    RunNotes notes(ctx, participants);
    RunScenario scenario(ctx, output, control, samples, can_recorder);
    RunRecorder recorder(ctx, control, samples, can_recorder);
    RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, participants, fault_sim, outcome);

    auto sub = control.hub().subscribe({.values = false, .events = false, .operations = false, .start_catalog = true});

    vehicle_sil::unit::InProcessRegistry registry;
    SimulationControllerOptions ctrlOpts;
    ctrlOpts.registry_uri = registry.uri;
    ctrlOpts.required_participants = {"Plain"};
    ctrlOpts.time_control = TimeControlOptions{.step = 10ms};
    SimulationController controller(ctrlOpts);
    control_silkit::HubTransport transport(control.hub(), controller.runtime());
    controller.set_start_window([&](const StartWindow& w) { start.window(transport, controller, w); });
    attach_controller(controls.time(), controller, 10, std::nullopt);
    {
        Command pause_cmd;
        pause_cmd.name = "pause";
        CHECK(controls.time().apply(pause_cmd, "api").accepted);
    }

    ParticipantRuntime peer(
        vehicle_sil::unit::coordinated_options("Plain", registry.uri, VirtualTimeOptions{10ms, std::nullopt}));
    peer.set_step_handler([](SimTime, SimDuration) {});

    std::thread joiner([&] {
        try
        {
            peer.start(vehicle_sil::test::scaled_timeout(30s));
        }
        catch (const std::exception&)
        {
        }
    });

    // Must return false immediately without entering hold_before_start() or publishing StartCatalog.
    CHECK(!start.wait_for_start(controller, transport));
    CHECK(start.before_start_failed());
    CHECK(!saw_holding.load(std::memory_order_acquire));
    CHECK(!controls.state().holding);
    CHECK(control.hub().start_catalog() == nullptr);
    const auto updates = sub->poll(0, 0ms);
    for (const auto& u : updates)
    {
        CHECK(!std::holds_alternative<control::StartCatalogUpdate>(u));
    }

    peer.request_stop("done");
    joiner.join();
    peer.stop("done");
}

TEST_CASE(individual_initial_start_staging_pre_spawn_gates_and_optional_exit_assessment)
{
    using namespace vehicle_sil::runner::detail;

    const auto make_initial_input = [](const std::filesystem::path& dir, bool required_flag) {
        IndividualInitialStartInput in;
        in.file = "sim.yaml";
        in.participant_base = dir;
        in.working_directory = process::utf8_from_path(dir);
        in.effective_participant.name = "Diag";
        in.effective_participant.enabled = true;
        in.effective_participant.required = required_flag;
        in.effective_participant.describe = true;
        in.effective_participant.line = 14;
        in.effective_participant.command = {"bin/diag"};
        in.result.status = ParticipantStatus::Described;
        in.result.executable = VEHICLE_SIL_PROCESS_HELPER;
        in.result.ecu.emplace();
        in.result.ecu->description.name = "Diag";
        in.result.ecu->description.step = 10ms;
        in.result.ecu->description.control = ControlOffer{"silkit", static_cast<int>(control::wire::kVersion),
                                                          static_cast<int>(control::wire::kRevision)};
        in.result.ecu->description.features = {
            std::string(ecu_executable::kFeatureAutonomousBatchStart),
            std::string(ecu_executable::kFeatureSampleEveryStep),
        };
        in.initial_timing.time_step_ms = 10;
        return in;
    };

    // 1. Pre-spawn revalidation rejection: 0 spawned children and pre_spawn_findings assessed.
    {
        StartBoundaryDirectory dir;
        const RunPlan plan = plan_individual_initial_run(make_initial_input(dir.path, false), RunChoices{});
        RunObservers observers;
        int reval_calls = 0;
        observers.revalidate_initial_peer = [&]() {
            ++reval_calls;
            InitialPeerRevalidation r;
            r.ok = false;
            r.findings.push_back(Finding{Severity::Error, "peer-executable-changed", "executable changed", 14,
                                         "sim.yaml", "Diag"});
            return r;
        };
        StopRequests stops;
        RunControls controls(stops);
        RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
        RunOutcome outcome = planned_outcome(plan);
        RunOutput output(ctx);
        RunParticipants participants(ctx, output, outcome, plan.base);

        int spawned = 0;
        CHECK(!participants.start_children_with(
            "silkit://127.0.0.1:8500", RunParticipants::Which::Others,
            [&](std::size_t, const StartTask&) -> long {
                ++spawned;
                return 1001;
            },
            [](std::size_t, std::size_t) {}, false, 1));
        CHECK_EQ(reval_calls, 1);
        CHECK_EQ(spawned, 0);
        const std::vector<Finding> findings = assess_run(outcome);
        CHECK_EQ(findings.size(), std::size_t{1});
        CHECK(findings[0].severity == Severity::Error);
        CHECK(findings[0].code == "peer-executable-changed");
    }

    // 2. Pre-spawn global Stop / SIGINT / TimeCommands "stop" (both before and during
    //    revalidate_initial_peer, even if revalidation also returns !ok): 0 children spawned,
    //    prior global stop always wins over concurrent executable replacement findings.
    for (const int stop_mode : {0, 1, 2})
    {
        for (const bool during_revalidation : {false, true})
        {
            StartBoundaryDirectory dir;
            const RunPlan plan = plan_individual_initial_run(make_initial_input(dir.path, false), RunChoices{});
            StopRequests stops;
            RunControls controls(stops);
            const auto issue_stop = [&] {
                if (stop_mode == 0)
                {
                    stops.request(stop_source::kStopCommand);
                }
                else if (stop_mode == 1)
                {
                    stops.request(SIGINT);
                }
                else
                {
                    CHECK(controls.time().apply(Command::make("stop"), "api").accepted);
                }
            };
            if (!during_revalidation)
            {
                issue_stop();
            }
            RunObservers observers;
            if (stop_mode == 1)
            {
                observers.interrupt_name = [] { return std::string("SIGINT"); };
            }
            int reval_calls = 0;
            observers.revalidate_initial_peer = [&]() {
                ++reval_calls;
                if (during_revalidation)
                {
                    issue_stop();
                }
                InitialPeerRevalidation failed;
                failed.ok = false;
                failed.findings.push_back(Finding{Severity::Error, "executable-changed",
                                                  "executable replaced concurrently", 14, "sim.yaml", "Diag"});
                return failed;
            };
            RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
            RunOutcome outcome = planned_outcome(plan);
            RunOutput output(ctx);
            RunParticipants participants(ctx, output, outcome, plan.base);

            int spawned = 0;
            CHECK(!participants.start_children_with(
                "silkit://127.0.0.1:8500", RunParticipants::Which::Others,
                [&](std::size_t, const StartTask&) -> long {
                    ++spawned;
                    return 1002;
                },
                [](std::size_t, std::size_t) {}, false, 1));
            CHECK_EQ(spawned, 0);
            CHECK_EQ(reval_calls, during_revalidation ? 1 : 0);
            CHECK(outcome.start.pre_spawn_findings.empty());
            if (stop_mode == 1)
            {
                CHECK(outcome.end.interrupted_kind == StopKind::Signal);
                CHECK(outcome.end.interrupted_by == "SIGINT");
                CHECK(end_reason(outcome) == EndReason::Interrupted);
            }
            else
            {
                CHECK(outcome.end.interrupted_kind == StopKind::Operator);
                CHECK(end_reason(outcome) == EndReason::Stopped);
                if (stop_mode == 2)
                {
                    CHECK(outcome.end.interrupted_by == "stop command");
                }
            }
            const std::vector<Finding> findings = assess_run(outcome);
            CHECK_EQ(findings.size(), std::size_t{1});
            CHECK(findings[0].severity == Severity::Note);
            CHECK(findings[0].code == (stop_mode == 1 ? "interrupted" : "stopped"));
        }
    }

    // 3. Initial inputs staging converts mapped variable names once, passes --initial-inputs,
    //    cleans up the temporary file on both normal cleanup and spawn StartError, and preserves
    //    first_error + log notification when both participant_not_started and log observers throw.
    for (const int sub : {0, 1, 2})
    {
        const bool fail_spawn = (sub >= 1);
        const bool double_throw = (sub == 2);
        StartBoundaryDirectory dir;
        IndividualInitialStartInput in = make_initial_input(dir.path, /*required_flag=*/false);
        control::VariableInfo actualVar;
        actualVar.name = "rpm";
        actualVar.type = control::ValueType::Real;
        actualVar.causality = control::Causality::Input;
        control::VariableMapping renameEntry;
        renameEntry.name = "target_rpm";
        renameEntry.from = "rpm";
        in.mapped_variables = control::MappedSchema::make({actualVar}, {renameEntry});
        in.initial_inputs = {control::Write{"target_rpm", 1500.0}};

        const RunPlan plan = plan_individual_initial_run(std::move(in), RunChoices{});
        struct ThrowingStartEvents : RunEvents
        {
            int not_started_calls = 0;
            int could_not_start_logs = 0;
            void registry(const std::string&) override {}
            void control_server(const std::string&, bool, bool) override {}
            void participant(const std::string&, ParticipantState) override {}
            void participant_not_started(const std::string&, const std::string&) override
            {
                ++not_started_calls;
                throw std::runtime_error("first_not_started_boom");
            }
            void participant_failed(const std::string&, std::string_view, const std::string&) override {}
            void participant_started(const std::string&, long, const std::vector<std::string>&,
                                     const std::string&) override
            {
            }
            void participant_ended(const std::string&, const ExitStatus&) override {}
            void participant_manual(const std::string&, const std::vector<std::string>&, const std::string&,
                                    const std::string&,
                                    const std::vector<std::pair<std::string, std::string>>&) override
            {
            }
            void control_link(const std::string&, std::string_view, std::optional<std::size_t>,
                              std::optional<int>) override
            {
            }
            void scenario_step(const ScenarioStepRun&) override {}
            void log(const std::string&, const std::string& text) override
            {
                if (text.find("could not be started") != std::string::npos)
                {
                    ++could_not_start_logs;
                    throw std::runtime_error("second_log_boom");
                }
            }
            void can_status(std::string_view, const std::vector<std::string>&) override {}
            void can_batch(const std::vector<std::string>&,
                           std::span<const vehicle_sil::runner::CapturedCanFrame>) override
            {
            }
            void can_dropped(const std::vector<std::pair<std::string, std::uint64_t>>&,
                             const std::vector<std::pair<std::string, std::uint64_t>>&) override
            {
            }
            void outside(const std::string&, std::uint64_t, std::uint64_t) override {}
            void finding(const std::string&, const Finding&) override {}
            void time(const TimeEvent&) override {}
            std::size_t waiting_events() const override { return 0; }
        } throwing_events;

        RunObservers observers;
        StopRequests stops;
        RunControls controls(stops);
        RunContext ctx{plan.config(), plan.check, plan, observers,
                       double_throw ? &throwing_events : nullptr, nullptr, controls, controls.time()};
        RunOutcome outcome = planned_outcome(plan);
        RunOutput output(ctx);
        RunParticipants participants(ctx, output, outcome, plan.base);

        std::filesystem::path staged_file;
        bool started = false;
        std::string caught;
        try
        {
            started = participants.start_children_with(
                "silkit://127.0.0.1:8500", RunParticipants::Which::Others,
                [&](std::size_t, const StartTask& task) -> long {
                    for (std::size_t a = 0; a + 1 < task.arguments.size(); ++a)
                    {
                        if (task.arguments[a] == ecu_executable::kInitialInputsArgument)
                        {
                            staged_file = process::path_from_utf8(task.arguments[a + 1]);
                        }
                    }
                    CHECK(!staged_file.empty());
                    CHECK(std::filesystem::exists(staged_file));
                    std::ifstream bin(staged_file, std::ios::binary);
                    const std::string raw((std::istreambuf_iterator<char>(bin)), std::istreambuf_iterator<char>());
                    const control::wire::Bytes bytes(raw.begin(), raw.end());
                    control::wire::CommandMessage decoded;
                    CHECK(!control::wire::decode_command(bytes, decoded));
                    CHECK_EQ(decoded.session, std::uint64_t{0});
                    CHECK_EQ(decoded.command.seq, std::uint64_t{0});
                    CHECK(!decoded.command.at.has_value());
                    CHECK(decoded.command.late == control::LatePolicy::Reject);
                    CHECK_EQ(decoded.command.writes.size(), std::size_t{1});
                    CHECK(decoded.command.writes[0].name == "rpm");
                    CHECK(decoded.command.writes[0].value == control::Value{1500.0});
                    if (fail_spawn)
                    {
                        throw process::StartError("missing executable", process::StartError::Cause::Executable);
                    }
                    return 1003;
                },
                [](std::size_t, std::size_t) {}, false, 1);
        }
        catch (const std::exception& e)
        {
            caught = e.what();
        }

        CHECK(!staged_file.empty());
        if (double_throw)
        {
            CHECK(caught == "first_not_started_boom");
            CHECK_EQ(throwing_events.not_started_calls, 1);
            CHECK_EQ(throwing_events.could_not_start_logs, 1);
            CHECK(!std::filesystem::exists(staged_file));
        }
        else if (fail_spawn)
        {
            CHECK(!started);
            CHECK(caught.empty());
            CHECK(!std::filesystem::exists(staged_file));
            const std::vector<Finding> findings = assess_run(outcome);
            CHECK_EQ(findings.size(), std::size_t{1});
            CHECK(findings[0].severity == Severity::Error);
            CHECK(findings[0].code == "start");
        }
        else
        {
            CHECK(started);
            CHECK(caught.empty());
            CHECK(std::filesystem::exists(staged_file));
            std::exception_ptr err;
            participants.end_children(false, 0, err);
            CHECK(!err);
            CHECK(!std::filesystem::exists(staged_file));
        }
    }

    // 4. Startup confirmation on an optional initial peer (normal/paused, allow_scenarios,
    //    pre-commit control disconnect preserving observed_samples == 1, and before_start failure
    //    leaving startup_connection_id == 0).
    for (const int mode : {0, 1, 2, 3})
    {
        const bool allow_scenarios = (mode == 1);
        const bool drop_before_commit = (mode == 2);
        const bool fail_before_start = (mode == 3);
        StartBoundaryDirectory dir;
        RunChoices choices;
        choices.start_paused = true;
        choices.allow_scenarios = allow_scenarios;
        RunPlan plan = plan_individual_initial_run(make_initial_input(dir.path, /*required_flag=*/false), choices);
        if (fail_before_start)
        {
            // Mark slot 0 as in_run for this no-subprocess unit setup so note_control inspects its link.
            plan.check.config->participants[0].manual = true;
        }

        StopRequests stops;
        RunControls controls(stops, /*start_paused=*/true, {}, /*scenario=*/false);
        controls.set_time_lock({});

        std::unique_ptr<control_silkit::AgentTransport> agent_transport;
        RunObservers observers;
        RunControl* control_ptr = nullptr;
        if (drop_before_commit)
        {
            observers.before_startup_commit = [&] {
                agent_transport.reset();
                CHECK(vehicle_sil::unit::eventually(
                    [&] {
                        const auto latest = control_ptr->hub().latest_of({"Diag"});
                        return !latest.empty() && !latest.front().connected;
                    },
                    10s));
            };
        }
        if (fail_before_start)
        {
            observers.before_start = [](const std::shared_ptr<control::Hub>&) {
                throw std::runtime_error("before_start hook rejected startup");
            };
        }

        RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
        RunOutcome outcome = planned_outcome(plan);
        RunOutput output(ctx);
        RunControl control(ctx, output);
        control_ptr = &control;
        RunSamples samples({"Diag"}, {});
        samples.tap(control.hub(), 10ms, [] { return SimTime{}; }, false);
        RunCanRecorder can_recorder;
        RunParticipants participants(ctx, output, outcome, plan.base);
        RunFaultSimulator fault_sim(ctx, output);
        RunNotes notes(ctx, participants);
        RunScenario scenario(ctx, output, control, samples, can_recorder);
        RunRecorder recorder(ctx, control, samples, can_recorder);
        RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, samples, participants,
                       fault_sim, outcome);

        // Mark slot 0 as in_run via manual flag on the outcome copy so note_control inspects it
        // without spawning an external helper process alongside the in-process runtime.
        outcome.participants[0].manual = true;

        vehicle_sil::unit::InProcessRegistry registry;
        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = registry.uri;
        ctrlOpts.required_participants = {"Diag"};
        ctrlOpts.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        ctrlOpts.autonomous_participants = true;
        SimulationController controller(ctrlOpts);
        controller.guard_from(SimTime{});
        if (allow_scenarios)
        {
            scenario.prepare(10ms);
        }
        control_silkit::HubTransport transport(control.hub(), controller.runtime());
        controller.set_start_window([&](const StartWindow& w) { start.window(transport, controller, w); });
        attach_controller(controls.time(), controller, 10, std::nullopt);

        ParticipantRuntimeOptions peerOpts;
        peerOpts.participant_name = "Diag";
        peerOpts.registry_uri = registry.uri;
        peerOpts.lifecycle_mode = LifecycleMode::Autonomous;
        peerOpts.virtual_time = VirtualTimeOptions{10ms, std::nullopt};
        if (!fail_before_start)
        {
            peerOpts.wait_for_controller_ready = "SimulationController";
        }
        ParticipantRuntime peer(peerOpts);
        control::Agent agent;
        double sig = 42.0;
        agent.output("sig", &sig);
        peer.set_step_handler([&](SimTime now, SimDuration) {
            agent.on_step_begin(now);
            agent.on_step_end(now);
        });
        agent_transport = std::make_unique<control_silkit::AgentTransport>(
            agent, peer, control_silkit::AgentTransportOptions{.step = 10ms, .last_word_wait = 200ms});

        std::thread joiner([&] {
            try
            {
                peer.start(vehicle_sil::test::scaled_timeout(30s));
            }
            catch (const std::exception&)
            {
            }
        });
        struct JoinPeerGuard
        {
            RunSamples& samples;
            ParticipantRuntime& peer;
            std::thread& joiner;
            std::unique_ptr<control_silkit::AgentTransport>& transport;
            ~JoinPeerGuard()
            {
                samples.untap();
                peer.request_stop("done");
                if (joiner.joinable())
                {
                    joiner.join();
                }
                transport.reset();
                peer.stop("done");
            }
        } peer_cleanup{samples, peer, joiner, agent_transport};

        const bool ok = start.wait_for_start(controller, transport);
        if (drop_before_commit)
        {
            CHECK(!ok);
            CHECK(controls.phase() != Phase::Running);
            CHECK_EQ(outcome.participants[0].startup_connection_id, control::ConnectionId{0});
            CHECK(outcome.end.failed_participant == "Diag");
            const auto obs = samples.observed_samples(0);
            CHECK_EQ(obs.count, std::uint64_t{1});
            CHECK(obs.first != nullptr && obs.first->time == SimTime{} && obs.first->sequence == 1);
        }
        else if (fail_before_start)
        {
            CHECK(!ok);
            CHECK(start.before_start_failed());
            CHECK(controls.phase() != Phase::Running);
            CHECK(outcome.participants[0].control == ControlLink::Connected);
            CHECK_EQ(outcome.participants[0].startup_connection_id, control::ConnectionId{0});
            CHECK(outcome.end.simulation == SimulationEnd::Aborted);
        }
        else
        {
            CHECK(ok);
            CHECK(controls.phase() == Phase::Running);
            CHECK(outcome.participants[0].startup_connection_id != 0);
            CHECK(outcome.participants[0].initial_sample.has_value());
            CHECK(outcome.participants[0].initial_sample->time == SimTime{});
            CHECK_EQ(outcome.participants[0].initial_sample->sequence, std::uint64_t{1});
            CHECK(!controller.is_peer_required_running("Diag"));

            // Follow one step beyond: optional Diag departing after startup commit does not fail controller.
            agent_transport.reset();
            peer.stop("optional exit after startup");
            CHECK(controller.runtime().wait_for_peer(
                "Diag",
                [](const PeerStatus& s) { return s.state == SilKit::Services::Orchestration::ParticipantState::Shutdown; },
                vehicle_sil::test::scaled_timeout(30s)));
            CHECK(!controller.failed_participant().has_value());
            if (allow_scenarios)
            {
                scenario.finish(controller, WatchResult{}, false, outcome);
            }
            controller.stop("done");
        }
    }

    // 5. Double observer throw during pre-commit child exit in confirm_initial_peer_startup:
    //    participant_ended throws first, participant_failed and log throw after; first_error is
    //    preserved while sibling notifications, TimeCommands detach, and controller abort all run.
    {
        StartBoundaryDirectory dir;
        const std::filesystem::path pid_file = dir.path / "diag.pid";
        IndividualInitialStartInput in = make_initial_input(dir.path, /*required_flag=*/false);
        in.effective_participant.command = {VEHICLE_SIL_PROCESS_HELPER, "--pid-file",
                                            process::utf8_from_path(pid_file), "--on-stop", "7", "--sleep-ms",
                                            "600000"};
        RunChoices choices;
        choices.start_paused = true;
        RunPlan plan = plan_individual_initial_run(std::move(in), choices);

        struct DoubleThrowEvents : RunEvents
        {
            std::atomic<int> ended_calls{0};
            std::atomic<int> failed_calls{0};
            std::atomic<int> did_not_start_logs{0};
            void registry(const std::string&) override {}
            void control_server(const std::string&, bool, bool) override {}
            void participant(const std::string&, ParticipantState) override {}
            void participant_not_started(const std::string&, const std::string&) override {}
            void participant_failed(const std::string&, std::string_view, const std::string&) override
            {
                failed_calls.fetch_add(1, std::memory_order_relaxed);
                throw std::runtime_error("second_participant_failed_boom");
            }
            void participant_started(const std::string&, long, const std::vector<std::string>&,
                                     const std::string&) override
            {
            }
            void participant_ended(const std::string&, const ExitStatus&) override
            {
                ended_calls.fetch_add(1, std::memory_order_relaxed);
                throw std::runtime_error("first_participant_ended_boom");
            }
            void participant_manual(const std::string&, const std::vector<std::string>&, const std::string&,
                                    const std::string&,
                                    const std::vector<std::pair<std::string, std::string>>&) override
            {
            }
            void control_link(const std::string&, std::string_view, std::optional<std::size_t>,
                              std::optional<int>) override
            {
            }
            void scenario_step(const ScenarioStepRun&) override {}
            void log(const std::string&, const std::string& text) override
            {
                if (text.find("did not start") != std::string::npos)
                {
                    did_not_start_logs.fetch_add(1, std::memory_order_relaxed);
                    throw std::runtime_error("third_log_boom");
                }
            }
            void can_status(std::string_view, const std::vector<std::string>&) override {}
            void can_batch(const std::vector<std::string>&,
                           std::span<const vehicle_sil::runner::CapturedCanFrame>) override
            {
            }
            void can_dropped(const std::vector<std::pair<std::string, std::uint64_t>>&,
                             const std::vector<std::pair<std::string, std::uint64_t>>&) override
            {
            }
            void outside(const std::string&, std::uint64_t, std::uint64_t) override {}
            void finding(const std::string&, const Finding&) override {}
            void time(const TimeEvent&) override {}
            std::size_t waiting_events() const override { return 0; }
        } events;

        StopRequests stops;
        RunControls controls(stops, /*start_paused=*/true, {}, /*scenario=*/false);
        controls.set_time_lock({});

        long child_pid = 0;
        RunObservers observers;
        observers.before_startup_commit = [&] {
            CHECK(child_pid > 0);
#ifdef _WIN32
            HANDLE h = OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE, FALSE, static_cast<DWORD>(child_pid));
            CHECK(h != nullptr);
            CHECK(TerminateProcess(h, 7) != 0);
            CHECK(WaitForSingleObject(h, static_cast<DWORD>(vehicle_sil::test::scaled_timeout(30s).count())) ==
                  WAIT_OBJECT_0);
            CloseHandle(h);
#else
            CHECK(::kill(static_cast<pid_t>(child_pid), SIGTERM) == 0);
            CHECK(vehicle_sil::test::wait_gone(child_pid, 30s));
#endif
        };

        RunContext ctx{plan.config(), plan.check, plan, observers, &events, nullptr, controls, controls.time()};
        RunOutcome outcome = planned_outcome(plan);
        RunOutput output(ctx);
        RunControl control(ctx, output);
        RunSamples samples({"Diag"}, {});
        samples.tap(control.hub(), 10ms, [] { return SimTime{}; }, false);
        RunCanRecorder can_recorder;
        RunParticipants participants(ctx, output, outcome, plan.base);
        RunFaultSimulator fault_sim(ctx, output);
        RunNotes notes(ctx, participants);
        RunScenario scenario(ctx, output, control, samples, can_recorder);
        RunRecorder recorder(ctx, control, samples, can_recorder);
        RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, samples, participants,
                       fault_sim, outcome);

        vehicle_sil::unit::InProcessRegistry registry;
        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = registry.uri;
        ctrlOpts.required_participants = {"Diag"};
        ctrlOpts.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        ctrlOpts.autonomous_participants = true;
        SimulationController controller(ctrlOpts);
        controller.guard_from(SimTime{});
        control_silkit::HubTransport transport(control.hub(), controller.runtime());
        controller.set_start_window([&](const StartWindow& w) { start.window(transport, controller, w); });
        attach_controller(controls.time(), controller, 10, std::nullopt);

        CHECK(participants.start_children(registry.uri, RunParticipants::Which::Others));
        child_pid = vehicle_sil::test::read_pid(process::utf8_from_path(pid_file), 20s);
        CHECK(child_pid > 0);

        ParticipantRuntimeOptions peerOpts;
        peerOpts.participant_name = "Diag";
        peerOpts.registry_uri = registry.uri;
        peerOpts.lifecycle_mode = LifecycleMode::Autonomous;
        peerOpts.virtual_time = VirtualTimeOptions{10ms, std::nullopt};
        peerOpts.wait_for_controller_ready = "SimulationController";
        ParticipantRuntime peer(peerOpts);
        control::Agent agent;
        double sig = 9.0;
        agent.output("sig", &sig);
        peer.set_step_handler([&](SimTime now, SimDuration) {
            agent.on_step_begin(now);
            agent.on_step_end(now);
        });
        auto agent_transport = std::make_unique<control_silkit::AgentTransport>(
            agent, peer, control_silkit::AgentTransportOptions{.step = 10ms, .last_word_wait = 200ms});
        std::thread joiner([&] {
            try
            {
                peer.start(vehicle_sil::test::scaled_timeout(30s));
            }
            catch (const std::exception&)
            {
            }
        });
        struct JoinSub5Guard
        {
            RunSamples& samples;
            RunParticipants& participants;
            ParticipantRuntime& peer;
            std::thread& joiner;
            std::unique_ptr<control_silkit::AgentTransport>& transport;
            ~JoinSub5Guard()
            {
                samples.untap();
                std::exception_ptr end_err;
                participants.end_children(false, 0, end_err);
                peer.request_stop("done");
                if (joiner.joinable())
                {
                    joiner.join();
                }
                transport.reset();
                peer.stop("done");
            }
        } sub5_cleanup{samples, participants, peer, joiner, agent_transport};

        std::string caught;
        try
        {
            static_cast<void>(start.wait_for_start(controller, transport));
        }
        catch (const std::exception& e)
        {
            caught = e.what();
        }
        CHECK(caught == "first_participant_ended_boom");
        CHECK_EQ(events.ended_calls.load(), 1);
        CHECK_EQ(events.failed_calls.load(), 1);
        CHECK_EQ(events.did_not_start_logs.load(), 1);
        CHECK_EQ(outcome.participants[0].startup_connection_id, control::ConnectionId{0});
        CHECK(controller.runtime().stop_requested());
        CHECK(!controls.time().apply(Command::make("pause"), "api").accepted);
    }

    // 6. TimeCommands::apply("stop") during pre-connect wait_for_start (without StopRequests)
    //    stops promptly as Operator Stopped instead of stalling to start_timeout_ms.
    {
        StartBoundaryDirectory dir;
        RunChoices choices;
        choices.start_timeout_ms = 30000;
        RunPlan plan = plan_individual_initial_run(make_initial_input(dir.path, /*required_flag=*/false), choices);

        StopRequests stops;
        RunControls controls(stops, /*start_paused=*/false, {}, /*scenario=*/false);
        controls.set_time_lock({});
        RunObservers observers;
        RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
        RunOutcome outcome = planned_outcome(plan);
        RunOutput output(ctx);
        RunControl control(ctx, output);
        RunSamples samples({"Diag"}, {});
        RunCanRecorder can_recorder;
        RunParticipants participants(ctx, output, outcome, plan.base);
        RunFaultSimulator fault_sim(ctx, output);
        RunNotes notes(ctx, participants);
        RunScenario scenario(ctx, output, control, samples, can_recorder);
        RunRecorder recorder(ctx, control, samples, can_recorder);
        RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, samples, participants,
                       fault_sim, outcome);

        vehicle_sil::unit::InProcessRegistry registry;
        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = registry.uri;
        ctrlOpts.required_participants = {"Diag"};
        ctrlOpts.time_control = TimeControlOptions{.step = 10ms, .start_paused = false};
        ctrlOpts.autonomous_participants = true;
        SimulationController controller(ctrlOpts);
        control_silkit::HubTransport transport(control.hub(), controller.runtime());
        attach_controller(controls.time(), controller, 10, std::nullopt);

        std::future<bool> wait_future =
            std::async(std::launch::async, [&] { return start.wait_for_start(controller, transport); });
        CHECK(controls.time().apply(Command::make("stop"), "api").accepted);
        CHECK(wait_future.wait_for(vehicle_sil::test::scaled_timeout(5s)) == std::future_status::ready);
        CHECK(!wait_future.get());
        CHECK(!outcome.start.timed_out);
        CHECK(outcome.end.interrupted_kind == StopKind::Operator);
        CHECK(outcome.end.interrupted_by == "stop command");
        CHECK(end_reason(outcome) == EndReason::Stopped);
    }

    // 7. Post-startup optional peer abnormal exit assessment: warning-only Completed (0 errors)
    //    when reaping is confirmed, unconfirmed reaping reason surfaced on Aborted failure, and
    //    accurate ended-before-stop-at note wording when closed because no virtual ECUs remained.
    for (const int sub : {0, 1, 2, 3, 4})
    {
        RunOutcome o;
        o.end.simulation = (sub == 3) ? SimulationEnd::Aborted : SimulationEnd::Ended;
        o.start.timeout_ms = 30000;
        o.end.stop_timeout_ms = 10000;
        o.timing.time_step_ms = 10;
        o.timing.late_tolerance_ms = 10;
        ParticipantRun diag = participant("Diag", 14, /*required=*/false);
        diag.ending = Ending::Exited;
        if (sub == 0)
        {
            diag.exit = ExitStatus{7, std::nullopt};
            o.end.stop_at_ms = 100;
            o.end.ended_without_virtual_ecus = true;
        }
        else if (sub == 1)
        {
            diag.exit = ExitStatus{0, std::nullopt};
            diag.optional_exit_warning = OptionalExitWarning::WithoutShutdown;
        }
        else if (sub == 2)
        {
            diag.exit = ExitStatus{0, std::nullopt};
            diag.optional_exit_warning = OptionalExitWarning::CleanShutdown;
        }
        else if (sub == 3)
        {
            diag.exit = ExitStatus{7, std::nullopt};
            diag.reap_unconfirmed = true;
            o.end.failed_participant = "Diag";
            o.end.failure_reason = "could not confirm output stream closure after participant exit";
        }
        else
        {
            diag.exit = ExitStatus{7, std::nullopt};
            diag.reap_unconfirmed = true;
        }
        o.participants = {diag};
        if (sub == 0)
        {
            CHECK(end_reason(o) == EndReason::Completed);
            const std::vector<Finding> findings = assess_run(o);
            CHECK_EQ(findings.size(), std::size_t{2});
            const auto note_it = std::find_if(findings.begin(), findings.end(),
                                              [](const Finding& f) { return f.code == "ended-before-stop-at"; });
            CHECK(note_it != findings.end());
            if (note_it != findings.end())
            {
                CHECK(note_it->severity == Severity::Note);
                CHECK(note_it->message.find("no virtual ECUs remained running") != std::string::npos);
                CHECK(note_it->message.find("a participant stopped it") == std::string::npos);
            }
        }
        else if (sub < 3)
        {
            CHECK(end_reason(o) == EndReason::Completed);
            const std::vector<Finding> findings = assess_run(o);
            CHECK_EQ(findings.size(), std::size_t{1});
            CHECK(findings[0].severity == Severity::Warning);
            CHECK(findings[0].code == "exit-code");
        }
        else if (sub == 3)
        {
            CHECK(end_reason(o) == EndReason::Failed);
            const std::vector<Finding> findings = assess_run(o);
            const auto err_it = std::find_if(findings.begin(), findings.end(), [](const Finding& f) {
                return f.severity == Severity::Error && f.code == "participant-failed";
            });
            CHECK(err_it != findings.end());
            if (err_it != findings.end())
            {
                CHECK(err_it->message.find("could not confirm output stream closure after participant exit") !=
                      std::string::npos);
                CHECK(err_it->message.find("exited with code 7") != std::string::npos);
            }
            CHECK(failure_clause(o.end, o.participants, o.outside)
                      .find("could not confirm output stream closure after participant exit") != std::string::npos);
        }
        else
        {
            const std::vector<Finding> findings = assess_run(o);
            const bool has_reap_err = std::any_of(findings.begin(), findings.end(), [](const Finding& f) {
                return f.severity == Severity::Error && f.code == "participant-failed" &&
                       f.message.find("reaping") != std::string::npos;
            });
            CHECK(has_reap_err);
        }
    }
}

TEST_CASE(optional_exit_watch_paused_stop_prestart_reap_and_dynamic_scenario_serialization)
{
    using namespace vehicle_sil::runner::detail;
    using vehicle_sil::test::scaled_timeout;
    namespace orch = SilKit::Services::Orchestration;

    const auto kill_helper_with_code = [](long pid, [[maybe_unused]] unsigned code = 7) {
        CHECK(pid > 0);
#ifdef _WIN32
        HANDLE h = OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE, FALSE, static_cast<DWORD>(pid));
        CHECK(h != nullptr);
        CHECK(TerminateProcess(h, code) != 0);
        CHECK(WaitForSingleObject(h, static_cast<DWORD>(scaled_timeout(30s).count())) == WAIT_OBJECT_0);
        CloseHandle(h);
#else
        CHECK(::kill(static_cast<pid_t>(pid), SIGTERM) == 0);
        CHECK(vehicle_sil::unit::eventually(
            [pid] {
                std::ifstream stat("/proc/" + std::to_string(pid) + "/stat");
                if (!stat.is_open())
                {
                    return ::kill(static_cast<pid_t>(pid), 0) != 0;
                }
                std::string content;
                std::getline(stat, content);
                const std::size_t rparen = content.rfind(')');
                return rparen != std::string::npos && rparen + 2 < content.size() && content[rparen + 2] == 'Z';
            },
            30s));
#endif
    };

    // 1. Atomic serialization under TimeCommands::State::mutex between begin_dynamic_scenario,
    //    end_dynamic_scenario, and try_detach_for_no_virtual_ecus.
    {
        TimeCommands commands(/*start_paused=*/true, {}, /*scenario=*/false, /*allow_scenarios=*/true);
        commands.set_time_lock({});
        CHECK(!TimeCommandsAccess::dynamic_scenario_running(commands));

        Command accepted = Command::make("run_scenario", 1);
        accepted.accepted = true;
        Command refused;
        CHECK(TimeCommandsAccess::begin_dynamic_scenario(commands, accepted, "api", {}, refused));
        CHECK(TimeCommandsAccess::dynamic_scenario_running(commands));

        // While dynamic_scenario_running is true under TimeCommands::State::mutex, conditional
        // detach refuses so an accepted dynamic scenario is never cut short as "no active test".
        std::exception_ptr err;
        CHECK(!TimeCommandsAccess::try_detach_for_no_virtual_ecus(commands, err));
        CHECK(!err);
        CHECK(TimeCommandsAccess::dynamic_scenario_running(commands));

        // Once the dynamic scenario finishes, try_detach_for_no_virtual_ecus commits atomically,
        // and any subsequent begin_dynamic_scenario is refused with the exact detach reason.
        TimeCommandsAccess::end_dynamic_scenario(commands, {});
        CHECK(!TimeCommandsAccess::dynamic_scenario_running(commands));
        CHECK(TimeCommandsAccess::try_detach_for_no_virtual_ecus(commands, err));
        CHECK(!err);

        Command late = Command::make("run_scenario", 2);
        late.accepted = true;
        Command late_refused;
        CHECK(!TimeCommandsAccess::begin_dynamic_scenario(commands, late, "api", {}, late_refused));
        CHECK(!late_refused.accepted);
        CHECK(late_refused.reason == reason::kNotRunning);
        CHECK(late_refused.message.find("it ended because no virtual ECUs remained running") != std::string::npos);
    }

    // 2. Non-sticky optional exit & single-shot live finding publication:
    //    Required A + optional B (autonomous_batch_start == true). B exits 7 while A runs on;
    //    B's exit-code warning is published once (not re-evaluated every poll); when A later
    //    pauses at 20 ms and is stopped via intentional request_peer_stop, the paused 0-ECU Run
    //    stays open in Phase::Running until global Stop.
    {
        StartBoundaryDirectory dir;
        const std::filesystem::path pid_b_file = dir.path / "B.pid";

        CheckReport check;
        check.file = "sim.yaml";
        check.config.emplace();
        {
            ParticipantConfig a;
            a.name = "A";
            a.required = true;
            a.describe = true;
            a.line = 10;
            a.command = {VEHICLE_SIL_PROCESS_HELPER, "--read-stdin", "--exit", "0"};
            check.config->participants.push_back(a);
            ParticipantResult ca;
            ca.status = ParticipantStatus::NotChecked;
            ca.executable = VEHICLE_SIL_PROCESS_HELPER;
            check.participants.push_back(ca);
        }
        {
            ParticipantConfig b;
            b.name = "B";
            b.required = false;
            b.describe = true;
            b.line = 20;
            b.command = {VEHICLE_SIL_PROCESS_HELPER, "--pid-file", process::utf8_from_path(pid_b_file), "--on-stop",
                         "7", "--out", "b_ready\n", "--sleep-ms", "600000"};
            check.config->participants.push_back(b);
            ParticipantResult cb;
            cb.status = ParticipantStatus::NotChecked;
            cb.executable = VEHICLE_SIL_PROCESS_HELPER;
            check.participants.push_back(cb);
        }
        RunChoices choices;
        choices.start_paused = true;
        RunPlan plan = plan_run(check, nullptr, dir.path, choices);
        plan.autonomous_batch_start = true;
        plan.poll = 10ms;

        struct CountingEvents : RunEvents
        {
            std::atomic<int> exit_code_findings{0};
            std::atomic<bool> b_ready{false};
            void registry(const std::string&) override {}
            void control_server(const std::string&, bool, bool) override {}
            void participant(const std::string&, ParticipantState) override {}
            void participant_not_started(const std::string&, const std::string&) override {}
            void participant_failed(const std::string&, std::string_view, const std::string&) override {}
            void participant_started(const std::string&, long, const std::vector<std::string>&,
                                     const std::string&) override
            {
            }
            void participant_ended(const std::string&, const ExitStatus&) override {}
            void participant_manual(const std::string&, const std::vector<std::string>&, const std::string&,
                                    const std::string&,
                                    const std::vector<std::pair<std::string, std::string>>&) override
            {
            }
            void control_link(const std::string&, std::string_view, std::optional<std::size_t>,
                              std::optional<int>) override
            {
            }
            void scenario_step(const ScenarioStepRun&) override {}
            void log(const std::string& source, const std::string& text) override
            {
                if (source == "B" && text == "b_ready")
                {
                    b_ready.store(true, std::memory_order_release);
                }
            }
            void can_status(std::string_view, const std::vector<std::string>&) override {}
            void can_batch(const std::vector<std::string>&,
                           std::span<const vehicle_sil::runner::CapturedCanFrame>) override
            {
            }
            void can_dropped(const std::vector<std::pair<std::string, std::uint64_t>>&,
                             const std::vector<std::pair<std::string, std::uint64_t>>&) override
            {
            }
            void outside(const std::string&, std::uint64_t, std::uint64_t) override {}
            void finding(const std::string&, const Finding& f) override
            {
                if (f.participant == "B" && f.code == "exit-code")
                {
                    exit_code_findings.fetch_add(1, std::memory_order_acq_rel);
                }
            }
            void time(const TimeEvent&) override {}
            std::size_t waiting_events() const override { return 0; }
        } events;

        vehicle_sil::unit::InProcessRegistry registry;
        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = registry.uri;
        ctrlOpts.required_participants = {"A"};
        ctrlOpts.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        ctrlOpts.autonomous_participants = true;
        SimulationController controller(ctrlOpts);

        ParticipantRuntimeOptions optA;
        optA.participant_name = "A";
        optA.registry_uri = registry.uri;
        optA.lifecycle_mode = LifecycleMode::Autonomous;
        optA.virtual_time = VirtualTimeOptions{10ms, std::nullopt};
        optA.wait_for_controller_ready = "SimulationController";
        std::optional<ParticipantRuntime> peerA;
        peerA.emplace(optA);
        control::Agent agentA;
        double sigA = 1.0;
        agentA.output("sig", &sigA);
        peerA->set_step_handler([&](SimTime now, SimDuration) {
            agentA.on_step_begin(now);
            agentA.on_step_end(now);
        });

        ParticipantRuntimeOptions optB = optA;
        optB.participant_name = "B";
        std::optional<ParticipantRuntime> peerB;
        peerB.emplace(optB);
        peerB->set_step_handler([](SimTime, SimDuration) {});

        StopRequests stops;
        RunControls controls(stops, /*start_paused=*/true, {}, /*scenario=*/false);
        controls.set_time_lock({});
        RunObservers observers;
        RunContext ctx{plan.config(), plan.check, plan, observers, &events, nullptr, controls, controls.time()};
        RunOutcome outcome = planned_outcome(plan);
        RunOutput output(ctx);
        RunControl control(ctx, output);
        control_silkit::HubTransport transport(control.hub(), controller.runtime());
        auto agentTransportA = std::make_unique<control_silkit::AgentTransport>(
            agentA, *peerA, control_silkit::AgentTransportOptions{.step = 10ms, .last_word_wait = 200ms});
        RunSamples samples({"A", "B"}, {});
        samples.tap(control.hub(), 10ms, [&] { return controller.runtime().now(); }, false);
        RunCanRecorder can_recorder;
        RunParticipants participants(ctx, output, outcome, plan.base);
        RunFaultSimulator fault_sim(ctx, output);
        RunNotes notes(ctx, participants);
        RunScenario scenario(ctx, output, control, samples, can_recorder);
        RunRecorder recorder(ctx, control, samples, can_recorder);
        RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, samples, participants,
                       fault_sim, outcome);
        RunWatch watch(ctx, output, notes, samples, scenario, recorder, can_recorder, start, participants,
                       fault_sim, outcome, {}, control.shared_hub().get());

        attach_controller(controls.time(), controller, 10, std::nullopt);
        CHECK(participants.start_children(registry.uri, RunParticipants::Which::Others));
        CHECK(vehicle_sil::unit::eventually([&] { return events.b_ready.load(std::memory_order_acquire); }, 20s));
        const long pidB = vehicle_sil::test::read_pid(process::utf8_from_path(pid_b_file), 20s);

        vehicle_sil::unit::start_together(controller, {&*peerA, &*peerB}, scaled_timeout(30s));
        CHECK(controller.wait_until_paused(scaled_timeout(20s)) == std::optional(SimTime{}));
        CHECK(vehicle_sil::unit::eventually(
            [&] {
                const auto latest = control.hub().latest_of({"A"});
                return !latest.empty() && latest.front().connected && latest.front().connection_id != 0;
            },
            20s));
        const control::ConnectionId connA = control.hub().latest_of({"A"}).front().connection_id;
        controls.set_phase(Phase::Running);
        RunControlsAccess::open_peer_stop_intake(controls);

        std::future<RunWatch::Watched> watch_future =
            std::async(std::launch::async, [&] { return watch.watch(controller); });

        // Optional B exits abnormally with code 7 while A remains active.
        peerB->stop("optional exit");
        peerB.reset();
        kill_helper_with_code(pidB, 7);
        CHECK(vehicle_sil::unit::eventually(
            [&] { return events.exit_code_findings.load(std::memory_order_acquire) == 1; }, 20s));

        // Step A to 20 ms and pause there.
        Command stepCmd = Command::make("step");
        stepCmd.ms = 20;
        CHECK(controls.time().apply(stepCmd, "api").accepted);
        CHECK(vehicle_sil::unit::eventually(
            [&] { return controller.time_state().settled_paused() && controller.time_state().now == SimTime{} + 20ms; },
            20s));
        CHECK_EQ(events.exit_code_findings.load(std::memory_order_acquire), 1);

        // Intentionally stop A while paused at 20 ms.
        std::promise<PeerStopOutcome> stopA_done;
        std::future<PeerStopOutcome> stopA_future = stopA_done.get_future();
        PeerStopRequest reqA;
        reqA.participant = "A";
        reqA.connection_id = connA;
        reqA.on_decision = [&](const PeerStopDecision& d) {
            if (d.accepted && peerA)
            {
                agentTransportA.reset();
                peerA->stop("cooperative stop");
                peerA.reset();
            }
        };
        reqA.on_complete = [&](const PeerStopOutcome& o) { stopA_done.set_value(o); };
        CHECK(controls.request_peer_stop(std::move(reqA)).accepted_for_watch);
        CHECK(stopA_future.wait_for(scaled_timeout(20s)) == std::future_status::ready);
        const PeerStopOutcome resA = stopA_future.get();
        CHECK(resA.completion == PeerStopCompletion::Stopped);
        CHECK(!participants.has_active_virtual_ecu());
        CHECK(!participants.should_close_for_optional_exit());

        // The paused Run must stay open in Phase::Running (watch_future still active after 3 polls).
        CHECK(watch_future.wait_for(45ms) == std::future_status::timeout);
        CHECK(controls.phase() == Phase::Running);

        // Global Stop via TimeCommands::apply("stop") now ends the paused Run cleanly as Stopped.
        CHECK(controls.time().apply(Command::make("stop"), "api").accepted);
        CHECK(watch_future.wait_for(scaled_timeout(20s)) == std::future_status::ready);
        const RunWatch::Watched watched = watch_future.get();
        CHECK(!watched.for_optional_exit);
        static_cast<void>(watch.settle(controller, watched));
        CHECK(outcome.end.simulation == SimulationEnd::Interrupted);
        CHECK(end_reason(outcome) == EndReason::Stopped);

        samples.untap();
        std::exception_ptr end_err;
        participants.end_children(true, 0, end_err);
        CHECK(!end_err);
        agentTransportA.reset();
        if (peerA)
        {
            peerA->stop("cleanup");
            peerA.reset();
        }
    }

    // 3. Pre-start optional exit (Ending::ExitedBeforeStart without ever joining SIL Kit) does not
    //    poison has_active_virtual_ecu(): after required A is individually stopped and sole
    //    remaining optional C exits 7, the Run closes automatically without hanging (both when B
    //    finishes reaping before C exits and when B's output pipe stays open past C's exit).
    for (const bool slow_prestart_pipe : {false, true})
    {
        StartBoundaryDirectory dir;
        const std::filesystem::path pid_b_file = dir.path / "B_pre.pid";
        const std::filesystem::path pid_b_child_file = dir.path / "B_grandchild.pid";
        const std::filesystem::path pid_c_file = dir.path / "C_post.pid";

        CheckReport check;
        check.file = "sim.yaml";
        check.config.emplace();
        {
            ParticipantConfig a;
            a.name = "A";
            a.required = true;
            a.describe = true;
            a.line = 10;
            a.command = {VEHICLE_SIL_PROCESS_HELPER, "--read-stdin", "--exit", "0"};
            check.config->participants.push_back(a);
            ParticipantResult ca;
            ca.status = ParticipantStatus::NotChecked;
            ca.executable = VEHICLE_SIL_PROCESS_HELPER;
            check.participants.push_back(ca);
        }
        {
            ParticipantConfig b;
            b.name = "B";
            b.required = false;
            b.describe = true;
            b.line = 20;
            if (slow_prestart_pipe)
            {
                b.command = {VEHICLE_SIL_PROCESS_HELPER, "--pid-file", process::utf8_from_path(pid_b_file),
                             "--spawn-sleeper", process::utf8_from_path(pid_b_child_file), "--exit", "7"};
            }
            else
            {
                b.command = {VEHICLE_SIL_PROCESS_HELPER, "--pid-file", process::utf8_from_path(pid_b_file),
                             "--exit", "7"};
            }
            check.config->participants.push_back(b);
            ParticipantResult cb;
            cb.status = ParticipantStatus::NotChecked;
            cb.executable = VEHICLE_SIL_PROCESS_HELPER;
            check.participants.push_back(cb);
        }
        {
            ParticipantConfig c;
            c.name = "C";
            c.required = false;
            c.describe = true;
            c.line = 30;
            c.command = {VEHICLE_SIL_PROCESS_HELPER, "--pid-file", process::utf8_from_path(pid_c_file), "--on-stop",
                         "7", "--out", "c_ready\n", "--sleep-ms", "600000"};
            check.config->participants.push_back(c);
            ParticipantResult cc;
            cc.status = ParticipantStatus::NotChecked;
            cc.executable = VEHICLE_SIL_PROCESS_HELPER;
            check.participants.push_back(cc);
        }

        RunChoices choices;
        choices.start_paused = true;
        RunPlan plan = plan_run(check, nullptr, dir.path, choices);
        plan.autonomous_batch_start = true;
        plan.poll = 10ms;

        std::atomic<bool> c_ready{false};
        RunObservers observers;
        observers.write_line = [&](std::string_view line) {
            if (line.find("[C] c_ready") != std::string_view::npos)
            {
                c_ready.store(true, std::memory_order_release);
            }
        };

        vehicle_sil::unit::InProcessRegistry registry;
        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = registry.uri;
        ctrlOpts.required_participants = {"A"};
        ctrlOpts.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        ctrlOpts.autonomous_participants = true;
        SimulationController controller(ctrlOpts);

        ParticipantRuntimeOptions optA;
        optA.participant_name = "A";
        optA.registry_uri = registry.uri;
        optA.lifecycle_mode = LifecycleMode::Autonomous;
        optA.virtual_time = VirtualTimeOptions{10ms, std::nullopt};
        optA.wait_for_controller_ready = "SimulationController";
        std::optional<ParticipantRuntime> peerA;
        peerA.emplace(optA);
        control::Agent agentA;
        double sigA = 1.0;
        agentA.output("sig", &sigA);
        peerA->set_step_handler([&](SimTime now, SimDuration) {
            agentA.on_step_begin(now);
            agentA.on_step_end(now);
        });

        ParticipantRuntimeOptions optC = optA;
        optC.participant_name = "C";
        std::optional<ParticipantRuntime> peerC;
        peerC.emplace(optC);
        peerC->set_step_handler([](SimTime, SimDuration) {});

        StopRequests stops;
        RunControls controls(stops, /*start_paused=*/true, {}, /*scenario=*/false);
        controls.set_time_lock({});
        RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
        RunOutcome outcome = planned_outcome(plan);
        RunOutput output(ctx);
        RunControl control(ctx, output);
        control_silkit::HubTransport transport(control.hub(), controller.runtime());
        auto agentTransportA = std::make_unique<control_silkit::AgentTransport>(
            agentA, *peerA, control_silkit::AgentTransportOptions{.step = 10ms, .last_word_wait = 200ms});
        RunSamples samples({"A", "B", "C"}, {});
        samples.tap(control.hub(), 10ms, [&] { return controller.runtime().now(); }, false);
        RunCanRecorder can_recorder;
        RunParticipants participants(ctx, output, outcome, plan.base);
        RunFaultSimulator fault_sim(ctx, output);
        RunNotes notes(ctx, participants);
        RunScenario scenario(ctx, output, control, samples, can_recorder);
        RunRecorder recorder(ctx, control, samples, can_recorder);
        RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, samples, participants,
                       fault_sim, outcome);
        RunWatch watch(ctx, output, notes, samples, scenario, recorder, can_recorder, start, participants,
                       fault_sim, outcome, {}, control.shared_hub().get());

        attach_controller(controls.time(), controller, 10, std::nullopt);
        CHECK(participants.start_children(registry.uri, RunParticipants::Which::Others));
        const long pidB = vehicle_sil::test::read_pid(process::utf8_from_path(pid_b_file), 20s);
        long pidBChild = 0;
        if (slow_prestart_pipe)
        {
            pidBChild = vehicle_sil::test::read_pid(process::utf8_from_path(pid_b_child_file), 20s);
        }
        CHECK(vehicle_sil::test::wait_gone(pidB, 20s));
        CHECK_EQ(participants.look_at_children(/*before_start=*/true), -1);
        CHECK(outcome.participants[1].ending == Ending::ExitedBeforeStart);

        CHECK(vehicle_sil::unit::eventually([&] { return c_ready.load(std::memory_order_acquire); }, 20s));
        const long pidC = vehicle_sil::test::read_pid(process::utf8_from_path(pid_c_file), 20s);

        // B never joins SIL Kit; only A and C join.
        vehicle_sil::unit::start_together(controller, {&*peerA, &*peerC}, scaled_timeout(30s));
        CHECK(controller.wait_until_paused(scaled_timeout(20s)) == std::optional(SimTime{}));
        CHECK(vehicle_sil::unit::eventually(
            [&] {
                const auto latest = control.hub().latest_of({"A"});
                return !latest.empty() && latest.front().connected && latest.front().connection_id != 0;
            },
            20s));
        const control::ConnectionId connA = control.hub().latest_of({"A"}).front().connection_id;
        controls.set_phase(Phase::Running);
        RunControlsAccess::open_peer_stop_intake(controls);

        std::future<RunWatch::Watched> watch_future =
            std::async(std::launch::async, [&] { return watch.watch(controller); });

        // Stop A intentionally first while C remains running.
        std::promise<PeerStopOutcome> stopA_done;
        std::future<PeerStopOutcome> stopA_future = stopA_done.get_future();
        PeerStopRequest reqA;
        reqA.participant = "A";
        reqA.connection_id = connA;
        reqA.on_decision = [&](const PeerStopDecision& d) {
            if (d.accepted && peerA)
            {
                agentTransportA.reset();
                peerA->stop("cooperative stop");
                peerA.reset();
            }
        };
        reqA.on_complete = [&](const PeerStopOutcome& o) { stopA_done.set_value(o); };
        CHECK(controls.request_peer_stop(std::move(reqA)).accepted_for_watch);
        CHECK(stopA_future.wait_for(scaled_timeout(20s)) == std::future_status::ready);
        CHECK(stopA_future.get().completion == PeerStopCompletion::Stopped);

        // Now sole remaining live optional C exits 7 -> Run closes automatically without hanging on dead B!
        peerC->stop("optional exit");
        peerC.reset();
        kill_helper_with_code(pidC, 7);

        CHECK(watch_future.wait_for(scaled_timeout(20s)) == std::future_status::ready);
        const RunWatch::Watched watched = watch_future.get();
        CHECK(watched.for_optional_exit);
        static_cast<void>(watch.settle(controller, watched));
        CHECK(outcome.end.simulation == SimulationEnd::Ended);
        CHECK(outcome.end.ended_without_virtual_ecus);
        CHECK(end_reason(outcome) == EndReason::Completed);
        if (slow_prestart_pipe)
        {
            CHECK(outcome.participants[1].left_processes);
            CHECK(vehicle_sil::test::wait_gone(pidBChild, 20s));
        }

        samples.untap();
        std::exception_ptr end_err;
        participants.end_children(true, 0, end_err);
        CHECK(!end_err);
        agentTransportA.reset();
        if (peerA)
        {
            peerA->stop("cleanup");
            peerA.reset();
        }
    }

    // 4. Optional reap failure with a pending PeerStopRequest: rejects using non-required wording
    //    ("participant 'B' already left the simulation") and preserves first_error if both an
    //    earlier observer and the PeerStopRequest callback throw.
    {
        StartBoundaryDirectory dir;
        const std::filesystem::path pid_b_file = dir.path / "B_hang.pid";

        CheckReport check;
        check.file = "sim.yaml";
        check.config.emplace();
        {
            ParticipantConfig a;
            a.name = "A";
            a.required = true;
            a.describe = true;
            a.line = 10;
            a.command = {VEHICLE_SIL_PROCESS_HELPER, "--read-stdin", "--exit", "0"};
            check.config->participants.push_back(a);
            ParticipantResult ca;
            ca.status = ParticipantStatus::NotChecked;
            ca.executable = VEHICLE_SIL_PROCESS_HELPER;
            check.participants.push_back(ca);
        }
        {
            ParticipantConfig b;
            b.name = "B";
            b.required = false;
            b.describe = true;
            b.line = 20;
            b.command = {VEHICLE_SIL_PROCESS_HELPER, "--pid-file", process::utf8_from_path(pid_b_file), "--out",
                         "b_alive\n", "--sleep-ms", "600000"};
            check.config->participants.push_back(b);
            ParticipantResult cb;
            cb.status = ParticipantStatus::NotChecked;
            cb.executable = VEHICLE_SIL_PROCESS_HELPER;
            check.participants.push_back(cb);
        }

        RunChoices choices;
        choices.start_paused = true;
        choices.stop_timeout_ms = 50;
        RunPlan plan = plan_run(check, nullptr, dir.path, choices);
        plan.autonomous_batch_start = true;
        plan.poll = 10ms;

        std::atomic<bool> b_alive{false};
        std::atomic<int> clock_step{0};
        const auto base_now = std::chrono::steady_clock::now();
        RunObservers observers;
        observers.write_line = [&](std::string_view line) {
            if (line.find("[B] b_alive") != std::string_view::npos)
            {
                b_alive.store(true, std::memory_order_release);
            }
        };

        vehicle_sil::unit::InProcessRegistry registry;
        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = registry.uri;
        ctrlOpts.required_participants = {"A"};
        ctrlOpts.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        ctrlOpts.autonomous_participants = true;
        SimulationController controller(ctrlOpts);

        ParticipantRuntimeOptions optA;
        optA.participant_name = "A";
        optA.registry_uri = registry.uri;
        optA.lifecycle_mode = LifecycleMode::Autonomous;
        optA.virtual_time = VirtualTimeOptions{10ms, std::nullopt};
        optA.wait_for_controller_ready = "SimulationController";
        ParticipantRuntime peerA(optA);
        peerA.set_step_handler([](SimTime, SimDuration) {});

        ParticipantRuntimeOptions optB = optA;
        optB.participant_name = "B";
        std::optional<ParticipantRuntime> peerB;
        peerB.emplace(optB);
        peerB->set_step_handler([](SimTime, SimDuration) {});

        StopRequests stops;
        RunControls controls(stops, /*start_paused=*/true, {}, /*scenario=*/false);
        controls.set_time_lock({});
        RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
        RunOutcome outcome = planned_outcome(plan);
        RunOutput output(ctx);
        RunControl control(ctx, output);
        control_silkit::HubTransport transport(control.hub(), controller.runtime());
        RunSamples samples({"A", "B"}, {});
        RunCanRecorder can_recorder;
        RunParticipants participants(ctx, output, outcome, plan.base);
        RunFaultSimulator fault_sim(ctx, output);
        RunNotes notes(ctx, participants);
        RunScenario scenario(ctx, output, control, samples, can_recorder);
        RunRecorder recorder(ctx, control, samples, can_recorder);
        RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, samples, participants,
                       fault_sim, outcome);
        RunWatch watch(
            ctx, output, notes, samples, scenario, recorder, can_recorder, start, participants, fault_sim, outcome,
            [&] { return base_now + std::chrono::milliseconds(clock_step.load(std::memory_order_acquire) * 1000); },
            control.shared_hub().get());

        attach_controller(controls.time(), controller, 10, std::nullopt);
        CHECK(participants.start_children(registry.uri, RunParticipants::Which::Others));
        CHECK(vehicle_sil::unit::eventually([&] { return b_alive.load(std::memory_order_acquire); }, 20s));

        vehicle_sil::unit::start_together(controller, {&peerA, &*peerB}, scaled_timeout(30s));
        CHECK(controller.wait_until_paused(scaled_timeout(20s)) == std::optional(SimTime{}));
        controls.set_phase(Phase::Running);
        RunControlsAccess::open_peer_stop_intake(controls);

        // Optional B leaves SIL Kit while its OS process stays alive past stop_timeout_ms -> reap fails!
        peerB->stop("leave silkit");
        peerB.reset();
        CHECK(controller.runtime().wait_for_peer(
            "B", [](const PeerStatus& s) { return s.state == orch::ParticipantState::Shutdown; },
            scaled_timeout(20s)));

        // Arm optional reap deadline at t=0, then advance synthetic watch clock past stop_timeout_ms
        // while a pending PeerStopRequest is queued whose callback throws.
        std::exception_ptr pre_err;
        const auto first_step = participants.step_optional_child_reaps(controller, control.hub(), base_now, pre_err);
        CHECK(!first_step.failure.has_value());
        clock_step.store(5, std::memory_order_release);

        std::string rejected_detail;
        PeerStopRequest req;
        req.participant = "A";
        req.connection_id = 99;
        req.on_decision = [&](const PeerStopDecision& d) {
            rejected_detail = d.detail;
            throw std::runtime_error("peer_stop_rejection_boom");
        };
        CHECK(controls.request_peer_stop(std::move(req)).accepted_for_watch);

        std::string caught;
        try
        {
            static_cast<void>(watch.watch(controller));
        }
        catch (const std::exception& e)
        {
            caught = e.what();
        }
        CHECK(caught == "peer_stop_rejection_boom");
        CHECK(outcome.end.failed_participant == "B");
        CHECK(outcome.participants[1].reap_unconfirmed);
        CHECK(rejected_detail == "participant 'B' already left the simulation");

        controller.abort();
        std::exception_ptr end_err;
        participants.end_children(true, 0, end_err);
        CHECK(!end_err);
        peerA.stop("cleanup");
    }
}

TEST_CASE(individual_initial_start_post_stage_revalidation_control_requirement_and_atomic_commit)
{
    using namespace vehicle_sil::runner::detail;
    namespace fs = std::filesystem;
    namespace orch = SilKit::Services::Orchestration;

    const auto make_initial_input = [](const fs::path& base_dir, const fs::path& work_dir, bool required_flag) {
        IndividualInitialStartInput in;
        in.file = "sim.yaml";
        in.participant_base = base_dir;
        in.working_directory = process::utf8_from_path(work_dir);
        in.effective_participant.name = "Diag";
        in.effective_participant.enabled = true;
        in.effective_participant.required = required_flag;
        in.effective_participant.describe = true;
        in.effective_participant.line = 14;
        in.effective_participant.command = {"bin/diag"};
        in.result.status = ParticipantStatus::Described;
        in.result.executable = VEHICLE_SIL_PROCESS_HELPER;
        in.result.ecu.emplace();
        in.result.ecu->description.name = "Diag";
        in.result.ecu->description.step = 10ms;
        in.result.ecu->description.control = ControlOffer{"silkit", static_cast<int>(control::wire::kVersion),
                                                          static_cast<int>(control::wire::kRevision)};
        in.result.ecu->description.features = {
            std::string(ecu_executable::kFeatureAutonomousBatchStart),
            std::string(ecu_executable::kFeatureSampleEveryStep),
        };
        in.initial_timing.time_step_ms = 10;
        return in;
    };

    const auto count_entries = [](const fs::path& dir) {
        std::size_t n = 0;
        std::error_code ec;
        for (const auto& entry : fs::directory_iterator(dir, ec))
        {
            static_cast<void>(entry);
            ++n;
        }
        return n;
    };

    // 1. Post-staging pre-spawn revalidation & Stop ordering, relative TMPDIR resolution across
    //    child working_directory change, and resilient temp-file cleanup retry on transient failure.
    {
        StartBoundaryDirectory dir;
        const fs::path staged_rel_dir = dir.path / "staged_rel_tmp";
        const fs::path child_work_dir = dir.path / "child_cwd";
        fs::create_directories(staged_rel_dir);
        fs::create_directories(child_work_dir);

        struct ScopedWorkingDirAndTmpEnv
        {
            fs::path old_cwd;
            fs::path chmod_guard_dir;
#ifdef _WIN32
            std::optional<std::wstring> old_tmp;
            std::optional<std::wstring> old_temp;
            std::optional<std::wstring> old_tmpdir;

            static void save_var(const wchar_t* name, std::optional<std::wstring>& slot)
            {
                const DWORD needed = ::GetEnvironmentVariableW(name, nullptr, 0);
                if (needed == 0 && ::GetLastError() == ERROR_ENVVAR_NOT_FOUND)
                {
                    slot.reset();
                    return;
                }
                std::wstring buf(needed, L'\0');
                const DWORD len = ::GetEnvironmentVariableW(name, buf.data(), needed);
                buf.resize(len);
                slot = std::move(buf);
            }
            static void set_var(const wchar_t* name, const std::wstring& val) noexcept
            {
                (void)::SetEnvironmentVariableW(name, val.c_str());
                (void)::_wputenv_s(name, val.c_str());
            }
            static void restore_var(const wchar_t* name, const std::optional<std::wstring>& saved) noexcept
            {
                if (saved.has_value())
                {
                    (void)::SetEnvironmentVariableW(name, saved->c_str());
                    (void)::_wputenv_s(name, saved->c_str());
                }
                else
                {
                    (void)::SetEnvironmentVariableW(name, nullptr);
                    (void)::_wputenv_s(name, L"");
                }
            }
#else
            std::optional<std::string> old_tmpdir;

            static std::optional<std::string> get_var(const char* name)
            {
                if (const char* v = std::getenv(name))
                {
                    return std::string(v);
                }
                return std::nullopt;
            }
            static void set_var(const char* name, const std::optional<std::string>& value)
            {
                if (value)
                {
                    ::setenv(name, value->c_str(), 1);
                }
                else
                {
                    ::unsetenv(name);
                }
            }
#endif
            ScopedWorkingDirAndTmpEnv(const fs::path& new_cwd, const fs::path& guard_dir, const std::string& rel_tmp) :
              old_cwd(fs::current_path()), chmod_guard_dir(guard_dir)
            {
#ifdef _WIN32
                save_var(L"TMP", old_tmp);
                save_var(L"TEMP", old_temp);
                save_var(L"TMPDIR", old_tmpdir);
                const std::wstring wide = process::path_from_utf8(rel_tmp).wstring();
                set_var(L"TMP", wide);
                set_var(L"TEMP", wide);
                set_var(L"TMPDIR", wide);
#else
                old_tmpdir = get_var("TMPDIR");
                set_var("TMPDIR", rel_tmp);
#endif
                fs::current_path(new_cwd);
            }
            ~ScopedWorkingDirAndTmpEnv()
            {
                std::error_code ec;
                fs::permissions(chmod_guard_dir, fs::perms::owner_all, fs::perm_options::replace, ec);
                fs::current_path(old_cwd, ec);
#ifdef _WIN32
                restore_var(L"TMP", old_tmp);
                restore_var(L"TEMP", old_temp);
                restore_var(L"TMPDIR", old_tmpdir);
#else
                set_var("TMPDIR", old_tmpdir);
#endif
            }
        } env_guard(dir.path, staged_rel_dir, "staged_rel_tmp");

        // 1a. Revalidation runs AFTER initial-inputs file staging: both executable mismatch and
        //     Stop arriving during/after staging yield 0 spawns and 0 leftover temp files.
        for (const bool stop_after_stage : {false, true})
        {
            IndividualInitialStartInput in = make_initial_input(dir.path, child_work_dir, false);
            in.initial_inputs = {control::Write{"u", std::int64_t{42}}};
            const RunPlan plan = plan_individual_initial_run(std::move(in), RunChoices{});

            StopRequests stops;
            RunControls controls(stops);
            RunObservers observers;
            std::size_t staged_during_reval = 0;
            observers.revalidate_initial_peer = [&] {
                staged_during_reval = count_entries(staged_rel_dir);
                if (stop_after_stage)
                {
                    stops.request(stop_source::kStopCommand);
                }
                InitialPeerRevalidation r;
                r.ok = false;
                r.findings.push_back(Finding{Severity::Error, "peer-executable-changed",
                                             "replaced during initial-inputs staging", 14, "sim.yaml", "Diag"});
                return r;
            };

            RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
            RunOutcome outcome = planned_outcome(plan);
            RunOutput output(ctx);
            RunParticipants participants(ctx, output, outcome, plan.base);

            int spawned = 0;
            CHECK(!participants.start_children_with(
                "silkit://127.0.0.1:8500", RunParticipants::Which::Others,
                [&](std::size_t, const StartTask&) -> long {
                    ++spawned;
                    return 2001;
                },
                [](std::size_t, std::size_t) {}, false, 1));
            CHECK_EQ(staged_during_reval, std::size_t{1});
            CHECK_EQ(spawned, 0);
            CHECK_EQ(count_entries(staged_rel_dir), std::size_t{0});
            if (stop_after_stage)
            {
                CHECK(outcome.start.pre_spawn_findings.empty());
                CHECK(end_reason(outcome) == EndReason::Stopped);
            }
            else
            {
                CHECK_EQ(outcome.start.pre_spawn_findings.size(), std::size_t{1});
                CHECK(outcome.start.pre_spawn_findings[0].code == "peer-executable-changed");
            }
        }

        // 1b. Recovery start immediately after rejected attempt: relative TMPDIR yields an absolute
        //     --initial-inputs path readable from child_cwd, and transient unlink failure (both 0500
        //     and 0000 parent dir modes) retains ownership so final RunParticipants teardown removes
        //     the file once writable again.
#ifndef _WIN32
        const std::vector<fs::perms> transient_dir_modes =
            (::geteuid() != 0)
                ? std::vector<fs::perms>{fs::perms::owner_read | fs::perms::owner_exec, fs::perms::none}
                : std::vector<fs::perms>{fs::perms::owner_all};
#else
        const std::vector<fs::perms> transient_dir_modes{fs::perms::owner_all};
#endif
        for (const fs::perms blocked_mode : transient_dir_modes)
        {
            IndividualInitialStartInput in = make_initial_input(dir.path, child_work_dir, false);
            in.initial_inputs = {control::Write{"u", std::int64_t{42}}};
            const RunPlan plan = plan_individual_initial_run(std::move(in), RunChoices{});

            StopRequests stops;
            RunControls controls(stops);
            RunObservers observers;
            int reval_calls = 0;
            observers.revalidate_initial_peer = [&] {
                ++reval_calls;
                return InitialPeerRevalidation{true, {}};
            };

            RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
            RunOutcome outcome = planned_outcome(plan);
            RunOutput output(ctx);
            fs::path staged_file;
            {
                RunParticipants participants(ctx, output, outcome, plan.base);
                int spawned = 0;
                CHECK(participants.start_children_with(
                    "silkit://127.0.0.1:8500", RunParticipants::Which::Others,
                    [&](std::size_t, const StartTask& task) -> long {
                        ++spawned;
                        CHECK(task.working_directory == child_work_dir);
                        for (std::size_t a = 0; a + 1 < task.arguments.size(); ++a)
                        {
                            if (task.arguments[a] == ecu_executable::kInitialInputsArgument)
                            {
                                staged_file = process::path_from_utf8(task.arguments[a + 1]);
                            }
                        }
                        CHECK(!staged_file.empty());
                        CHECK(staged_file.is_absolute());
                        // Resolving from child_work_dir succeeds because staged_file is absolute.
                        const fs::path from_child_cwd = task.working_directory / staged_file;
                        CHECK(fs::exists(from_child_cwd));
                        return 2002;
                    },
                    [](std::size_t, std::size_t) {}, false, 1));
                CHECK_EQ(reval_calls, 1);
                CHECK_EQ(spawned, 1);
                CHECK(fs::exists(staged_file));

#ifndef _WIN32
                if (::geteuid() != 0)
                {
                    fs::permissions(staged_rel_dir, blocked_mode, fs::perm_options::replace);
                    std::exception_ptr err;
                    participants.end_children(false, 0, err);
                    CHECK(!err);
                    CHECK(!outcome.participants[0].reap_unconfirmed);
                    CHECK(outcome.participants[0].initial_inputs_cleanup_unconfirmed);
                    const std::vector<Finding> end_findings = assess_run(outcome);
                    CHECK(std::any_of(end_findings.begin(), end_findings.end(), [](const Finding& f) {
                        return f.severity == Severity::Error && f.code == "participant-failed" &&
                               f.participant == "Diag" &&
                               f.message.find("could not confirm temporary initial-inputs file removal") !=
                                   std::string::npos;
                    }));
                    fs::permissions(staged_rel_dir, fs::perms::owner_all, fs::perm_options::replace);
                    // Unlink was blocked by 0500 / 0000 parent dir; path ownership must remain for destructor retry.
                    CHECK(fs::exists(staged_file));
                }
                else
                {
                    std::exception_ptr err;
                    participants.end_children(false, 0, err);
                    CHECK(!err);
                    CHECK(!outcome.participants[0].initial_inputs_cleanup_unconfirmed);
                }
#else
                (void)blocked_mode;
                std::exception_ptr err;
                participants.end_children(false, 0, err);
                CHECK(!err);
                CHECK(!outcome.participants[0].initial_inputs_cleanup_unconfirmed);
#endif
            }
            CHECK(!fs::exists(staged_file));
            CHECK_EQ(count_entries(staged_rel_dir), std::size_t{0});
        }

#ifndef _WIN32
        // 1b. Partial write failure (RLIMIT_FSIZE=1) coupled with synchronous 0500 unlink denial:
        //     exclusive file creation immediately records ownership on RunParticipants, preserves the
        //     original "cannot write temporary initial-inputs file" start error, deletes the 1-byte
        //     partial file on destructor retry once 0700 is restored (0 leftovers), and emits an
        //     additional Error finding without losing start_error when 0500 persists through Run end.
        if (::geteuid() != 0)
        {
            static const char* g_partial_write_chmod_dir = nullptr;
            const auto on_sigxfsz = +[](int) noexcept {
                if (const char* d = g_partial_write_chmod_dir; d != nullptr)
                {
                    static_cast<void>(::chmod(d, 0500));
                }
            };

            for (const bool restore_before_finalize : {true, false})
            {
                const std::string dir_str = staged_rel_dir.native();
                fs::permissions(staged_rel_dir, fs::perms::owner_all, fs::perm_options::replace);
                CHECK_EQ(count_entries(staged_rel_dir), std::size_t{0});

                struct ScopedFsizeAndSigxfsz
                {
                    struct rlimit saved_rlim{};
                    struct sigaction saved_sa{};
                    bool has_rlim = false;
                    bool has_sa = false;
                    ScopedFsizeAndSigxfsz(const char* target_dir, void (*handler)(int) noexcept)
                    {
                        g_partial_write_chmod_dir = target_dir;
                        struct sigaction sa{};
                        sa.sa_handler = handler;
                        sigemptyset(&sa.sa_mask);
                        sa.sa_flags = 0;
                        has_sa = (::sigaction(SIGXFSZ, &sa, &saved_sa) == 0);
                        if (::getrlimit(RLIMIT_FSIZE, &saved_rlim) == 0)
                        {
                            struct rlimit tiny = saved_rlim;
                            tiny.rlim_cur = 1;
                            has_rlim = (::setrlimit(RLIMIT_FSIZE, &tiny) == 0);
                        }
                    }
                    void restore() noexcept
                    {
                        if (has_rlim)
                        {
                            static_cast<void>(::setrlimit(RLIMIT_FSIZE, &saved_rlim));
                            has_rlim = false;
                        }
                        if (has_sa)
                        {
                            static_cast<void>(::sigaction(SIGXFSZ, &saved_sa, nullptr));
                            has_sa = false;
                        }
                        g_partial_write_chmod_dir = nullptr;
                    }
                    ~ScopedFsizeAndSigxfsz() noexcept { restore(); }
                };

                IndividualInitialStartInput in = make_initial_input(dir.path, child_work_dir, false);
                in.initial_inputs = {control::Write{"u", std::int64_t{42}}};
                const RunPlan plan = plan_individual_initial_run(std::move(in), RunChoices{});

                StopRequests stops;
                RunControls controls(stops);
                RunObservers observers;
                RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
                RunOutcome outcome = planned_outcome(plan);
                RunOutput output(ctx);

                {
                    RunParticipants participants(ctx, output, outcome, plan.base);
                    int spawned = 0;
                    {
                        ScopedFsizeAndSigxfsz limit_guard(dir_str.c_str(), on_sigxfsz);
                        CHECK(!participants.start_children_with(
                            "silkit://127.0.0.1:8500", RunParticipants::Which::Others,
                            [&](std::size_t, const StartTask&) -> long {
                                ++spawned;
                                return 2003;
                            },
                            [](std::size_t, std::size_t) {}, false, 1));
                    }
                    CHECK_EQ(spawned, 0);
                    CHECK(outcome.participants[0].start_error ==
                          std::string("cannot write temporary initial-inputs file"));
                    // While 0500 blocked the immediate unlink, the 1-byte partial file is still on disk
                    // and owned by RunParticipants.
                    CHECK_EQ(count_entries(staged_rel_dir), std::size_t{1});

                    if (restore_before_finalize)
                    {
                        fs::permissions(staged_rel_dir, fs::perms::owner_all, fs::perm_options::replace);
                    }
                    std::exception_ptr err;
                    participants.end_children(false, 0, err);
                    CHECK(!err);

                    const std::vector<Finding> findings = assess_run(outcome);
                    if (restore_before_finalize)
                    {
                        CHECK(!outcome.participants[0].initial_inputs_cleanup_unconfirmed);
                        CHECK_EQ(count_entries(staged_rel_dir), std::size_t{0});
                        CHECK_EQ(findings.size(), std::size_t{1});
                        if (!findings.empty())
                        {
                            CHECK(findings[0].severity == Severity::Error);
                            CHECK(findings[0].code == std::string("start"));
                            CHECK(findings[0].message.find("cannot write temporary initial-inputs file") !=
                                  std::string::npos);
                        }
                        // Restore 0500 -> 0700 already done; destructor sees 0 remaining files.
                    }
                    else
                    {
                        CHECK(outcome.participants[0].initial_inputs_cleanup_unconfirmed);
                        CHECK_EQ(findings.size(), std::size_t{2});
                        if (findings.size() == std::size_t{2})
                        {
                            // Original write failure cause remains the primary (first) Error finding.
                            CHECK(findings[0].severity == Severity::Error);
                            CHECK(findings[0].code == std::string("start"));
                            CHECK(findings[0].message.find("cannot write temporary initial-inputs file") !=
                                  std::string::npos);
                            CHECK(findings[1].severity == Severity::Error);
                            CHECK(findings[1].code == std::string("participant-failed"));
                            CHECK(findings[1].message.find(
                                      "could not confirm temporary initial-inputs file removal") !=
                                  std::string::npos);
                        }
                        // Restoring 0700 right before ~RunParticipants() verifies destructor best-effort
                        // cleanup still deletes the partial file without throwing.
                        fs::permissions(staged_rel_dir, fs::perms::owner_all, fs::perm_options::replace);
                    }
                }
                CHECK_EQ(count_entries(staged_rel_dir), std::size_t{0});
            }
        }
#endif
    }

    // 2. Runner defense-in-depth: confirm_initial_peer_startup rejects targets without a compatible
    //    silkit standard control offer (absent control or mismatched wire_version), even when
    //    initial_inputs are omitted and allow_scenarios is false, followed by a succeeding control peer.
    for (const int variant : {0, 1, 2})
    {
        StartBoundaryDirectory dir;
        IndividualInitialStartInput in = make_initial_input(dir.path, dir.path, /*required_flag=*/false);
        if (variant == 0)
        {
            in.result.ecu->description.control.reset();
        }
        else if (variant == 1)
        {
            in.result.ecu->description.control->wire_version = static_cast<int>(control::wire::kVersion) - 1;
        }
        RunChoices choices;
        choices.start_paused = true;
        choices.allow_scenarios = false;
        const RunPlan plan = plan_individual_initial_run(std::move(in), choices);

        StopRequests stops;
        RunControls controls(stops, /*start_paused=*/true, {}, /*scenario=*/false);
        controls.set_time_lock({});
        RunObservers observers;
        RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
        RunOutcome outcome = planned_outcome(plan);
        outcome.participants[0].manual = true;
        RunOutput output(ctx);
        RunControl control(ctx, output);
        RunSamples samples({"Diag"}, {});
        samples.tap(control.hub(), 10ms, [] { return SimTime{}; }, false);
        RunCanRecorder can_recorder;
        RunParticipants participants(ctx, output, outcome, plan.base);
        RunFaultSimulator fault_sim(ctx, output);
        RunNotes notes(ctx, participants);
        RunScenario scenario(ctx, output, control, samples, can_recorder);
        RunRecorder recorder(ctx, control, samples, can_recorder);
        RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, samples, participants,
                       fault_sim, outcome);

        vehicle_sil::unit::InProcessRegistry registry;
        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = registry.uri;
        ctrlOpts.required_participants = {"Diag"};
        ctrlOpts.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        ctrlOpts.autonomous_participants = true;
        SimulationController controller(ctrlOpts);
        controller.guard_from(SimTime{});
        control_silkit::HubTransport transport(control.hub(), controller.runtime());
        controller.set_start_window([&](const StartWindow& w) { start.window(transport, controller, w); });
        attach_controller(controls.time(), controller, 10, std::nullopt);

        ParticipantRuntimeOptions peerOpts;
        peerOpts.participant_name = "Diag";
        peerOpts.registry_uri = registry.uri;
        peerOpts.lifecycle_mode = LifecycleMode::Autonomous;
        peerOpts.virtual_time = VirtualTimeOptions{10ms, std::nullopt};
        peerOpts.wait_for_controller_ready = "SimulationController";
        ParticipantRuntime peer(peerOpts);
        control::Agent agent;
        double sig = 7.0;
        agent.output("sig", &sig);
        peer.set_step_handler([&](SimTime now, SimDuration) {
            if (variant == 2)
            {
                agent.on_step_begin(now);
                agent.on_step_end(now);
            }
        });
        std::unique_ptr<control_silkit::AgentTransport> agent_transport;
        if (variant == 2)
        {
            agent_transport = std::make_unique<control_silkit::AgentTransport>(
                agent, peer, control_silkit::AgentTransportOptions{.step = 10ms, .last_word_wait = 200ms});
        }

        std::thread joiner([&] {
            try
            {
                peer.start(vehicle_sil::test::scaled_timeout(30s));
            }
            catch (const std::exception&)
            {
            }
        });
        struct PeerGuard
        {
            RunSamples& samples;
            ParticipantRuntime& peer;
            std::thread& joiner;
            std::unique_ptr<control_silkit::AgentTransport>& transport;
            ~PeerGuard()
            {
                samples.untap();
                peer.request_stop("done");
                if (joiner.joinable())
                {
                    joiner.join();
                }
                transport.reset();
                peer.stop("done");
            }
        } guard{samples, peer, joiner, agent_transport};

        const bool ok = start.wait_for_start(controller, transport);
        if (variant < 2)
        {
            CHECK(!ok);
            CHECK(controls.phase() != Phase::Running);
            CHECK_EQ(outcome.participants[0].startup_connection_id, control::ConnectionId{0});
            CHECK(!outcome.participants[0].initial_sample.has_value());
            CHECK(controller.is_peer_required_running("Diag"));
            CHECK(outcome.end.failed_participant == "Diag");
        }
        else
        {
            CHECK(ok);
            CHECK(controls.phase() == Phase::Running);
            CHECK(outcome.participants[0].startup_connection_id != 0);
            CHECK(outcome.participants[0].initial_sample.has_value());
            CHECK_EQ(outcome.participants[0].initial_sample->sequence, std::uint64_t{1});
            CHECK(!controller.is_peer_required_running("Diag"));
            controller.stop("done");
        }
    }

    // 3. Hub::with_live_connection mutual exclusion and both-order Hub connection invalidation vs
    //    startup obligation commit (including Hub disconnect while SIL Kit PeerStatus is still Running).
    {
        // 3a. Direct lock-ordering & mutual exclusion proof on Hub::with_live_connection:
        //     an in-flight agent_disconnected(H) blocks while with_live_connection holds Hub::mutex_
        //     and invalidates subsequent with_live_connection calls immediately once released.
        control::Hub hub;
        RunSamples samples({"Diag"}, {});
        samples.tap(hub, 10ms, [] { return SimTime{}; }, false);
        struct DummyLink : control::AgentLink
        {
            bool send(const control::Command&) override { return true; }
        };
        auto link = std::make_shared<DummyLink>();
        control::PeerHello hello;
        hello.participant = "Diag";
        hello.incarnation = "inc-1";
        control::VariableInfo u_var;
        u_var.name = "u";
        u_var.type = control::ValueType::Real;
        u_var.causality = control::Causality::Output;
        hello.schema = {u_var};
        const control::ConnectionId h = hub.agent_connected(hello, link);
        hub.agent_values(h, control::Snapshot{SimTime{}, 1, {42.0}});

        std::mutex sync_m;
        std::condition_variable sync_cv;
        bool inside_commit = false;
        bool release_commit = false;
        std::atomic<bool> disconnect_started{false};
        std::atomic<bool> disconnect_finished{false};

        std::thread commit_thread([&] {
            const bool ran = hub.with_live_connection("Diag", h, "inc-1", [&] {
                {
                    const std::lock_guard lk(sync_m);
                    inside_commit = true;
                }
                sync_cv.notify_all();
                std::unique_lock lk(sync_m);
                sync_cv.wait(lk, [&] { return release_commit; });
                // While Hub::mutex_ is held here, disconnect_thread cannot invalidate H or clear sample.
                CHECK(!disconnect_finished.load(std::memory_order_acquire));
                const auto first = samples.current_connection_first_sample(0, "inc-1");
                CHECK(first != nullptr && first->sequence == 1);
            });
            CHECK(ran);
        });

        {
            std::unique_lock lk(sync_m);
            sync_cv.wait(lk, [&] { return inside_commit; });
        }
        std::thread disconnect_thread([&] {
            disconnect_started.store(true, std::memory_order_release);
            hub.agent_disconnected(h);
            disconnect_finished.store(true, std::memory_order_release);
        });
        CHECK(vehicle_sil::unit::eventually([&] { return disconnect_started.load(std::memory_order_acquire); }, 5s));
        CHECK(!disconnect_finished.load(std::memory_order_acquire));
        {
            const std::lock_guard lk(sync_m);
            release_commit = true;
        }
        sync_cv.notify_all();
        commit_thread.join();
        disconnect_thread.join();

        CHECK(disconnect_finished.load(std::memory_order_acquire));
        CHECK(samples.current_connection_first_sample(0, "inc-1") == nullptr);
        bool after_disconnect_called = false;
        CHECK(!hub.with_live_connection("Diag", h, "inc-1", [&] { after_disconnect_called = true; }));
        CHECK(!after_disconnect_called);
        samples.untap();
    }

    // 3b. Both orders on real RunStart + HubTransport + SimulationController:
    //     - Order A (Hub connection invalidated while SIL Kit PeerStatus is still Running and
    //       HubTransport LinkInfo is still Connected): startup commit MUST reject (H == 0,
    //       must_stay_running remains true, Phase::Running never entered).
    //     - Order B (Hub connection invalidated immediately AFTER startup commit): startup commits
    //       H != 0, lowers optional obligation to false, enters Phase::Running, and cleanly handles
    //       the subsequent peer departure.
    for (const bool disconnect_before_commit : {true, false})
    {
        StartBoundaryDirectory dir;
        RunChoices choices;
        choices.start_paused = true;
        const RunPlan plan =
            plan_individual_initial_run(make_initial_input(dir.path, dir.path, /*required_flag=*/false), choices);

        StopRequests stops;
        RunControls controls(stops, /*start_paused=*/true, {}, /*scenario=*/false);
        controls.set_time_lock({});
        RunObservers observers;
        RunControl* control_ptr = nullptr;
        if (disconnect_before_commit)
        {
            observers.before_startup_commit = [&] {
                const auto latest = control_ptr->hub().latest_of({"Diag"});
                CHECK(!latest.empty() && latest.front().connected && latest.front().connection_id != 0);
                // Invalidate Hub connection directly while SIL Kit PeerStatus("Diag") stays Running!
                control_ptr->hub().agent_disconnected(latest.front().connection_id);
            };
        }

        RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
        RunOutcome outcome = planned_outcome(plan);
        outcome.participants[0].manual = true;
        RunOutput output(ctx);
        RunControl control(ctx, output);
        control_ptr = &control;
        RunSamples samples({"Diag"}, {});
        samples.tap(control.hub(), 10ms, [] { return SimTime{}; }, false);
        RunCanRecorder can_recorder;
        RunParticipants participants(ctx, output, outcome, plan.base);
        RunFaultSimulator fault_sim(ctx, output);
        RunNotes notes(ctx, participants);
        RunScenario scenario(ctx, output, control, samples, can_recorder);
        RunRecorder recorder(ctx, control, samples, can_recorder);
        RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, samples, participants,
                       fault_sim, outcome);

        vehicle_sil::unit::InProcessRegistry registry;
        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = registry.uri;
        ctrlOpts.required_participants = {"Diag"};
        ctrlOpts.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        ctrlOpts.autonomous_participants = true;
        SimulationController controller(ctrlOpts);
        controller.guard_from(SimTime{});
        control_silkit::HubTransport transport(control.hub(), controller.runtime());
        controller.set_start_window([&](const StartWindow& w) { start.window(transport, controller, w); });
        attach_controller(controls.time(), controller, 10, std::nullopt);

        ParticipantRuntimeOptions peerOpts;
        peerOpts.participant_name = "Diag";
        peerOpts.registry_uri = registry.uri;
        peerOpts.lifecycle_mode = LifecycleMode::Autonomous;
        peerOpts.virtual_time = VirtualTimeOptions{10ms, std::nullopt};
        peerOpts.wait_for_controller_ready = "SimulationController";
        ParticipantRuntime peer(peerOpts);
        control::Agent agent;
        double sig = 42.0;
        agent.output("sig", &sig);
        peer.set_step_handler([&](SimTime now, SimDuration) {
            agent.on_step_begin(now);
            agent.on_step_end(now);
        });
        auto agent_transport = std::make_unique<control_silkit::AgentTransport>(
            agent, peer, control_silkit::AgentTransportOptions{.step = 10ms, .last_word_wait = 200ms});

        std::thread joiner([&] {
            try
            {
                peer.start(vehicle_sil::test::scaled_timeout(30s));
            }
            catch (const std::exception&)
            {
            }
        });
        struct OrderGuard
        {
            RunSamples& samples;
            ParticipantRuntime& peer;
            std::thread& joiner;
            std::unique_ptr<control_silkit::AgentTransport>& transport;
            ~OrderGuard()
            {
                samples.untap();
                peer.request_stop("done");
                if (joiner.joinable())
                {
                    joiner.join();
                }
                transport.reset();
                peer.stop("done");
            }
        } guard{samples, peer, joiner, agent_transport};

        const bool ok = start.wait_for_start(controller, transport);
        if (disconnect_before_commit)
        {
            CHECK(!ok);
            CHECK(controls.phase() != Phase::Running);
            CHECK_EQ(outcome.participants[0].startup_connection_id, control::ConnectionId{0});
            CHECK(!outcome.participants[0].initial_sample.has_value());
            CHECK(controller.is_peer_required_running("Diag"));
            CHECK(outcome.end.failed_participant == "Diag");
        }
        else
        {
            CHECK(ok);
            CHECK(controls.phase() == Phase::Running);
            const control::ConnectionId committed_h = outcome.participants[0].startup_connection_id;
            CHECK(committed_h != 0);
            CHECK(!controller.is_peer_required_running("Diag"));

            // Disconnect immediately after startup commitment: treated as post-startup optional departure.
            control.hub().agent_disconnected(committed_h);
            agent_transport.reset();
            peer.stop("post-commit optional exit");
            CHECK(controller.runtime().wait_for_peer(
                "Diag", [](const PeerStatus& s) { return s.state == orch::ParticipantState::Shutdown; },
                vehicle_sil::test::scaled_timeout(30s)));
            CHECK(!controller.failed_participant().has_value());
            controller.stop("done");
        }
    }

    // 3b-ii. Exact recheck -> commit_startup_peer_obligation window on real RunStart + HubTransport +
    //        SimulationController: holding ParticipantRuntime::peers_mutex_ while RunStart enters
    //        Hub::with_live_connection (acquiring Hub::mutex_ before peers_mutex_) proves that a
    //        concurrent Hub::agent_disconnected(H) cannot overtake commit_startup_peer_obligation
    //        and produce a committed startup on an already-disconnected H.
    {
#ifdef __linux__
        const auto linux_thread_is_sleeping = [](long tid) -> bool {
            if (tid <= 0)
            {
                return false;
            }
            std::ifstream stat_in("/proc/self/task/" + std::to_string(tid) + "/stat");
            std::string line;
            if (!std::getline(stat_in, line))
            {
                return false;
            }
            const std::size_t rparen = line.rfind(')');
            return rparen != std::string::npos && rparen + 2 < line.size() && line[rparen + 2] == 'S';
        };
#endif

        StartBoundaryDirectory dir;
        RunChoices choices;
        choices.start_paused = true;
        const RunPlan plan =
            plan_individual_initial_run(make_initial_input(dir.path, dir.path, /*required_flag=*/false), choices);

        StopRequests stops;
        RunControls controls(stops, /*start_paused=*/true, {}, /*scenario=*/false);
        controls.set_time_lock({});

        std::mutex sync_m;
        std::condition_variable sync_cv;
        bool peers_mutex_held = false;
        bool release_peers_mutex = false;
        std::atomic<bool> hook_returning{false};
        std::atomic<bool> disconnect_calling{false};
        std::atomic<bool> disconnect_finished{false};
        std::atomic<bool> disconnect_completed_while_peers_held{false};
        [[maybe_unused]] std::atomic<long> runner_tid{0};
        [[maybe_unused]] std::atomic<long> disconnector_tid{0};
        control::ConnectionId target_h = 0;
        std::thread peers_holder;
        std::thread disconnector;

        RunControl* control_ptr = nullptr;
        SimulationController* controller_ptr = nullptr;
        RunObservers observers;
        observers.before_startup_commit = [&] {
            const auto latest = control_ptr->hub().latest_of({"Diag"});
            CHECK(!latest.empty() && latest.front().connected && latest.front().connection_id != 0);
            target_h = latest.front().connection_id;
#ifdef __linux__
            runner_tid.store(static_cast<long>(::syscall(SYS_gettid)), std::memory_order_release);
#endif
            peers_holder = std::thread([&] {
                bool held_once = false;
                static_cast<void>(controller_ptr->runtime().wait_for_peer(
                    "Diag",
                    [&](const PeerStatus&) {
                        if (!held_once)
                        {
                            held_once = true;
                            std::unique_lock lk(sync_m);
                            peers_mutex_held = true;
                            sync_cv.notify_all();
                            const auto max_hold =
                                std::chrono::steady_clock::now() + vehicle_sil::test::scaled_timeout(2s);
                            while (!release_peers_mutex && std::chrono::steady_clock::now() < max_hold)
                            {
#ifdef __linux__
                                if (disconnect_calling.load(std::memory_order_acquire) &&
                                    linux_thread_is_sleeping(disconnector_tid.load(std::memory_order_acquire)))
                                {
                                    sync_cv.wait_for(lk, 1ms);
                                    if (!release_peers_mutex &&
                                        linux_thread_is_sleeping(disconnector_tid.load(std::memory_order_acquire)))
                                    {
                                        break;
                                    }
                                    continue;
                                }
                                sync_cv.wait_for(lk, 1ms);
#else
                                if (disconnect_calling.load(std::memory_order_acquire))
                                {
                                    sync_cv.wait_for(lk, 60ms);
                                    break;
                                }
                                sync_cv.wait_for(lk, 2ms);
#endif
                            }
                            if (disconnect_finished.load(std::memory_order_acquire))
                            {
                                disconnect_completed_while_peers_held.store(true, std::memory_order_release);
                            }
                            peers_mutex_held = false;
                            release_peers_mutex = true;
                        }
                        return true;
                    },
                    vehicle_sil::test::scaled_timeout(30s)));
            });

            {
                std::unique_lock lk(sync_m);
                sync_cv.wait(lk, [&] { return peers_mutex_held; });
            }

            disconnector = std::thread([&] {
#ifdef __linux__
                disconnector_tid.store(static_cast<long>(::syscall(SYS_gettid)), std::memory_order_release);
                static_cast<void>(vehicle_sil::unit::eventually(
                    [&] {
                        const long rtid = runner_tid.load(std::memory_order_acquire);
                        if (!hook_returning.load(std::memory_order_acquire) || !linux_thread_is_sleeping(rtid))
                        {
                            return false;
                        }
                        std::unique_lock lk(sync_m);
                        sync_cv.wait_for(lk, 2ms, [&] { return release_peers_mutex; });
                        return linux_thread_is_sleeping(rtid);
                    },
                    500ms));
#else
                static_cast<void>(vehicle_sil::unit::eventually(
                    [&] { return hook_returning.load(std::memory_order_acquire); }, 200ms));
                {
                    std::unique_lock lk(sync_m);
                    sync_cv.wait_for(lk, 20ms, [&] { return release_peers_mutex; });
                }
#endif
                disconnect_calling.store(true, std::memory_order_release);
                sync_cv.notify_all();
                control_ptr->hub().agent_disconnected(target_h);
                {
                    const std::lock_guard lk(sync_m);
                    disconnect_finished.store(true, std::memory_order_release);
                    if (peers_mutex_held)
                    {
                        disconnect_completed_while_peers_held.store(true, std::memory_order_release);
                    }
                    release_peers_mutex = true;
                }
                sync_cv.notify_all();
            });

            hook_returning.store(true, std::memory_order_release);
        };

        RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
        RunOutcome outcome = planned_outcome(plan);
        outcome.participants[0].manual = true;
        RunOutput output(ctx);
        RunControl control(ctx, output);
        control_ptr = &control;
        RunSamples samples({"Diag"}, {});
        samples.tap(control.hub(), 10ms, [] { return SimTime{}; }, false);
        RunCanRecorder can_recorder;
        RunParticipants participants(ctx, output, outcome, plan.base);
        RunFaultSimulator fault_sim(ctx, output);
        RunNotes notes(ctx, participants);
        RunScenario scenario(ctx, output, control, samples, can_recorder);
        RunRecorder recorder(ctx, control, samples, can_recorder);
        RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, samples, participants,
                       fault_sim, outcome);

        vehicle_sil::unit::InProcessRegistry registry;
        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = registry.uri;
        ctrlOpts.required_participants = {"Diag"};
        ctrlOpts.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        ctrlOpts.autonomous_participants = true;
        SimulationController controller(ctrlOpts);
        controller_ptr = &controller;
        controller.guard_from(SimTime{});
        control_silkit::HubTransport transport(control.hub(), controller.runtime());
        controller.set_start_window([&](const StartWindow& w) { start.window(transport, controller, w); });
        attach_controller(controls.time(), controller, 10, std::nullopt);

        ParticipantRuntimeOptions peerOpts;
        peerOpts.participant_name = "Diag";
        peerOpts.registry_uri = registry.uri;
        peerOpts.lifecycle_mode = LifecycleMode::Autonomous;
        peerOpts.virtual_time = VirtualTimeOptions{10ms, std::nullopt};
        peerOpts.wait_for_controller_ready = "SimulationController";
        ParticipantRuntime peer(peerOpts);
        control::Agent agent;
        double sig = 42.0;
        agent.output("sig", &sig);
        peer.set_step_handler([&](SimTime now, SimDuration) {
            agent.on_step_begin(now);
            agent.on_step_end(now);
        });
        auto agent_transport = std::make_unique<control_silkit::AgentTransport>(
            agent, peer, control_silkit::AgentTransportOptions{.step = 10ms, .last_word_wait = 200ms});

        std::thread joiner([&] {
            try
            {
                peer.start(vehicle_sil::test::scaled_timeout(30s));
            }
            catch (const std::exception&)
            {
            }
        });
        struct WindowRaceGuard
        {
            std::mutex& sync_m;
            std::condition_variable& sync_cv;
            bool& release_peers_mutex;
            std::thread& peers_holder;
            std::thread& disconnector;
            RunSamples& samples;
            ParticipantRuntime& peer;
            std::thread& joiner;
            std::unique_ptr<control_silkit::AgentTransport>& transport;
            ~WindowRaceGuard()
            {
                {
                    const std::lock_guard lk(sync_m);
                    release_peers_mutex = true;
                }
                sync_cv.notify_all();
                if (peers_holder.joinable())
                {
                    peers_holder.join();
                }
                if (disconnector.joinable())
                {
                    disconnector.join();
                }
                samples.untap();
                peer.request_stop("done");
                if (joiner.joinable())
                {
                    joiner.join();
                }
                transport.reset();
                peer.stop("done");
            }
        } guard{sync_m, sync_cv, release_peers_mutex, peers_holder, disconnector, samples, peer, joiner,
                agent_transport};

        const bool ok = start.wait_for_start(controller, transport);
        if (peers_holder.joinable())
        {
            peers_holder.join();
        }
        if (disconnector.joinable())
        {
            disconnector.join();
        }
        CHECK(disconnect_finished.load(std::memory_order_acquire));
        // If agent_disconnected(H) completed while peers_mutex_ was still held (before
        // commit_startup_peer_obligation could acquire peers_mutex_), startup MUST NOT commit H!
        CHECK(!(ok && disconnect_completed_while_peers_held.load(std::memory_order_acquire)));
        if (ok)
        {
            CHECK_EQ(outcome.participants[0].startup_connection_id, target_h);
            CHECK(!controller.is_peer_required_running("Diag"));
            controller.stop("done");
        }
        else
        {
            CHECK_EQ(outcome.participants[0].startup_connection_id, control::ConnectionId{0});
            CHECK(controller.is_peer_required_running("Diag"));
        }
    }

    // 3b-iii. Hub live-connection verification inside with_live_connection:
    //         even when HubTransport::links() still shows confirmed_h Connected/ready and RunSamples
    //         still holds a (0 ns, seq 1) sample for confirmed_incarnation, invalidating the Hub
    //         connection (or rotating to a replacement Hub connection) rejects startup commitment (H == 0).
    for (const bool rotate_to_replacement_link : {false, true})
    {
        struct ReplacementLink : control::AgentLink
        {
            bool send(const control::Command&) override { return false; }
        };

        StartBoundaryDirectory dir;
        RunChoices choices;
        choices.start_paused = true;
        const RunPlan plan =
            plan_individual_initial_run(make_initial_input(dir.path, dir.path, /*required_flag=*/false), choices);

        StopRequests stops;
        RunControls controls(stops, /*start_paused=*/true, {}, /*scenario=*/false);
        controls.set_time_lock({});
        RunControl* control_ptr = nullptr;
        RunSamples* samples_ptr = nullptr;
        auto replacement_link = std::make_shared<ReplacementLink>();
        RunObservers observers;
        observers.before_startup_commit = [&] {
            const auto latest = control_ptr->hub().latest_of({"Diag"});
            CHECK(!latest.empty() && latest.front().connected && latest.front().connection_id != 0);
            if (!rotate_to_replacement_link)
            {
                // Untap RunSamples first so current_connection_first_sample stays non-null (0 ns, seq 1)
                // while HubTransport::links() also stays Connected/ready on confirmed_h: only
                // Hub::with_live_connection observes that confirmed_h was disconnected on Hub!
                samples_ptr->untap();
                control_ptr->hub().agent_disconnected(latest.front().connection_id);
            }
            else
            {
                control::PeerHello replacement_hello;
                replacement_hello.participant = "Diag";
                replacement_hello.incarnation = latest.front().incarnation;
                control::VariableInfo sig_var;
                sig_var.name = "sig";
                sig_var.type = control::ValueType::Real;
                sig_var.causality = control::Causality::Output;
                replacement_hello.schema = {sig_var};
                const control::ConnectionId h2 =
                    control_ptr->hub().agent_connected(replacement_hello, replacement_link);
                CHECK(h2 != latest.front().connection_id);
                control_ptr->hub().agent_values(h2, control::Snapshot{SimTime{}, 1, {42.0}});
            }
        };

        RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
        RunOutcome outcome = planned_outcome(plan);
        outcome.participants[0].manual = true;
        RunOutput output(ctx);
        RunControl control(ctx, output);
        control_ptr = &control;
        RunSamples samples({"Diag"}, {});
        samples_ptr = &samples;
        samples.tap(control.hub(), 10ms, [] { return SimTime{}; }, false);
        RunCanRecorder can_recorder;
        RunParticipants participants(ctx, output, outcome, plan.base);
        RunFaultSimulator fault_sim(ctx, output);
        RunNotes notes(ctx, participants);
        RunScenario scenario(ctx, output, control, samples, can_recorder);
        RunRecorder recorder(ctx, control, samples, can_recorder);
        RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, samples, participants,
                       fault_sim, outcome);

        vehicle_sil::unit::InProcessRegistry registry;
        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = registry.uri;
        ctrlOpts.required_participants = {"Diag"};
        ctrlOpts.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        ctrlOpts.autonomous_participants = true;
        SimulationController controller(ctrlOpts);
        controller.guard_from(SimTime{});
        control_silkit::HubTransport transport(control.hub(), controller.runtime());
        controller.set_start_window([&](const StartWindow& w) { start.window(transport, controller, w); });
        attach_controller(controls.time(), controller, 10, std::nullopt);

        ParticipantRuntimeOptions peerOpts;
        peerOpts.participant_name = "Diag";
        peerOpts.registry_uri = registry.uri;
        peerOpts.lifecycle_mode = LifecycleMode::Autonomous;
        peerOpts.virtual_time = VirtualTimeOptions{10ms, std::nullopt};
        peerOpts.wait_for_controller_ready = "SimulationController";
        ParticipantRuntime peer(peerOpts);
        control::Agent agent;
        double sig = 42.0;
        agent.output("sig", &sig);
        peer.set_step_handler([&](SimTime now, SimDuration) {
            agent.on_step_begin(now);
            agent.on_step_end(now);
        });
        auto agent_transport = std::make_unique<control_silkit::AgentTransport>(
            agent, peer, control_silkit::AgentTransportOptions{.step = 10ms, .last_word_wait = 200ms});

        std::thread joiner([&] {
            try
            {
                peer.start(vehicle_sil::test::scaled_timeout(30s));
            }
            catch (const std::exception&)
            {
            }
        });
        struct UnreadyGuard
        {
            RunSamples& samples;
            ParticipantRuntime& peer;
            std::thread& joiner;
            std::unique_ptr<control_silkit::AgentTransport>& transport;
            ~UnreadyGuard()
            {
                samples.untap();
                peer.request_stop("done");
                if (joiner.joinable())
                {
                    joiner.join();
                }
                transport.reset();
                peer.stop("done");
            }
        } guard{samples, peer, joiner, agent_transport};

        CHECK(!start.wait_for_start(controller, transport));
        CHECK(controls.phase() != Phase::Running);
        CHECK_EQ(outcome.participants[0].startup_connection_id, control::ConnectionId{0});
        CHECK(!outcome.participants[0].initial_sample.has_value());
        CHECK(controller.is_peer_required_running("Diag"));
        CHECK(outcome.end.failed_participant == "Diag");
    }

    // 3b-iv. Real AgentTransport final-word termination (published without sample, transitioning
    //        HubTransport to LinkState::Ended before Hub::agent_ended acquires Hub::mutex_) vs
    //        startup obligation commit across all orderings:
    //        - mode 0: final-word Ended completes before commit while SIL Kit PeerStatus("Diag") is
    //          still Running -> startup rejects (H == 0, must_stay_running == true).
    //        - mode 1: final-word Ended is published in HubTransport while Hub::mutex_ is held (so
    //          transport.link("Diag")->state == Ended and must_stay_running == true before
    //          Hub::agent_ended can enter Hub::mutex_) -> handler_mutex serialization ensures
    //          startup rejects (H == 0, must_stay_running == true).
    //        - mode 2: concurrent final-word teardown racing the exact obligation-commit window
    //          while peers_mutex_ is held -> handler_mutex prevents LinkState::Ended from ever
    //          overtaking commit_startup_peer_obligation (never commits H != 0 after Ended was
    //          published under active startup obligation).
    //        - mode 3: final-word Ended immediately after startup commit -> H != 0 committed,
    //          optional obligation lowered to false, post-commit departure does not fail controller.
    for (const int end_mode : {0, 1, 2, 3})
    {
#ifdef __linux__
        const auto linux_tid_sleeping = [](long tid) -> bool {
            if (tid <= 0)
            {
                return false;
            }
            std::ifstream stat_in("/proc/self/task/" + std::to_string(tid) + "/stat");
            std::string line;
            if (!std::getline(stat_in, line))
            {
                return false;
            }
            const std::size_t rparen = line.rfind(')');
            return rparen != std::string::npos && rparen + 2 < line.size() && line[rparen + 2] == 'S';
        };
#endif
        StartBoundaryDirectory dir;
        RunChoices choices;
        choices.start_paused = true;
        const RunPlan plan =
            plan_individual_initial_run(make_initial_input(dir.path, dir.path, /*required_flag=*/false), choices);

        StopRequests stops;
        RunControls controls(stops, /*start_paused=*/true, {}, /*scenario=*/false);
        controls.set_time_lock({});

        std::mutex sync_m;
        std::condition_variable sync_cv;
        bool hub_held = false;
        bool release_hub = false;
        bool peers_held = false;
        bool release_peers = false;
        std::atomic<bool> hook_leaving{false};
        std::atomic<bool> finisher_done{false};
        std::atomic<bool> ended_published_while_startup_required{false};
        [[maybe_unused]] std::atomic<long> runner_tid{0};
        control::ConnectionId target_h = 0;
        std::string target_inc;
        std::thread hub_holder;
        std::thread peers_holder;
        std::thread finisher;

        RunControl* control_ptr = nullptr;
        SimulationController* controller_ptr = nullptr;
        control_silkit::HubTransport* transport_ptr = nullptr;
        std::unique_ptr<control_silkit::AgentTransport> agent_transport;

        RunObservers observers;
        if (end_mode == 0)
        {
            observers.before_startup_commit = [&] {
                const auto latest = control_ptr->hub().latest_of({"Diag"});
                CHECK(!latest.empty() && latest.front().connected && latest.front().connection_id != 0);
                // Destroy AgentTransport so it sends its final step message (without sample) while
                // the peer's SIL Kit ParticipantRuntime stays Running.
                agent_transport.reset();
                CHECK(vehicle_sil::unit::eventually(
                    [&] {
                        const auto info = transport_ptr->link("Diag");
                        return info.has_value() && info->state == control_silkit::LinkState::Ended;
                    },
                    vehicle_sil::test::scaled_timeout(10s)));
                CHECK(is_running(controller_ptr->runtime().peer_status("Diag")));
            };
        }
        else if (end_mode == 1)
        {
            observers.before_startup_commit = [&] {
                const auto latest = control_ptr->hub().latest_of({"Diag"});
                CHECK(!latest.empty() && latest.front().connected && latest.front().connection_id != 0);
                target_h = latest.front().connection_id;
                target_inc = latest.front().incarnation;
#ifdef __linux__
                runner_tid.store(static_cast<long>(::syscall(SYS_gettid)), std::memory_order_release);
#endif
                hub_holder = std::thread([&] {
                    const bool live =
                        control_ptr->hub().with_live_connection("Diag", target_h, target_inc, [&] {
                            std::unique_lock lk(sync_m);
                            hub_held = true;
                            sync_cv.notify_all();
                            sync_cv.wait(lk, [&] { return release_hub; });
                        });
                    CHECK(live);
                });
                {
                    std::unique_lock lk(sync_m);
                    sync_cv.wait(lk, [&] { return hub_held; });
                }
                finisher = std::thread([&] {
                    agent_transport.reset();
                    finisher_done.store(true, std::memory_order_release);
                });
                // Wait until HubTransport::State::end has already published LinkState::Ended in
                // names["Diag"] while hub->agent_ended() is still blocked on Hub::mutex_!
                CHECK(vehicle_sil::unit::eventually(
                    [&] {
                        const auto info = transport_ptr->link("Diag");
                        return info.has_value() && info->state == control_silkit::LinkState::Ended;
                    },
                    vehicle_sil::test::scaled_timeout(10s)));
                CHECK(controller_ptr->is_peer_required_running("Diag"));
                ended_published_while_startup_required.store(true, std::memory_order_release);

                // Release Hub::mutex_ asynchronously once RunStart proceeds past before_startup_commit
                // toward startup commit.
                peers_holder = std::thread([&] {
#ifdef __linux__
                    static_cast<void>(vehicle_sil::unit::eventually(
                        [&] {
                            const long rtid = runner_tid.load(std::memory_order_acquire);
                            return hook_leaving.load(std::memory_order_acquire) && linux_tid_sleeping(rtid);
                        },
                        300ms));
#else
                    static_cast<void>(vehicle_sil::unit::eventually(
                        [&] { return hook_leaving.load(std::memory_order_acquire); }, 200ms));
#endif
                    {
                        const std::lock_guard lk(sync_m);
                        release_hub = true;
                    }
                    sync_cv.notify_all();
                });
                hook_leaving.store(true, std::memory_order_release);
            };
        }
        else if (end_mode == 2)
        {
            observers.before_startup_commit = [&] {
                const auto latest = control_ptr->hub().latest_of({"Diag"});
                CHECK(!latest.empty() && latest.front().connected && latest.front().connection_id != 0);
                target_h = latest.front().connection_id;
#ifdef __linux__
                runner_tid.store(static_cast<long>(::syscall(SYS_gettid)), std::memory_order_release);
#endif
                peers_holder = std::thread([&] {
                    bool held_once = false;
                    static_cast<void>(controller_ptr->runtime().wait_for_peer(
                        "Diag",
                        [&](const PeerStatus&) {
                            if (!held_once)
                            {
                                held_once = true;
                                {
                                    const std::lock_guard lk(sync_m);
                                    peers_held = true;
                                }
                                sync_cv.notify_all();
                                std::unique_lock lk(sync_m);
                                sync_cv.wait_for(lk, vehicle_sil::test::scaled_timeout(2s),
                                                 [&] { return release_peers; });
                                const auto info = transport_ptr->link("Diag");
                                if (info && info->state == control_silkit::LinkState::Ended)
                                {
                                    ended_published_while_startup_required.store(true, std::memory_order_release);
                                }
                            }
                            return true;
                        },
                        vehicle_sil::test::scaled_timeout(30s)));
                });
                {
                    std::unique_lock lk(sync_m);
                    sync_cv.wait(lk, [&] { return peers_held; });
                }
                finisher = std::thread([&] {
#ifdef __linux__
                    static_cast<void>(vehicle_sil::unit::eventually(
                        [&] {
                            const long rtid = runner_tid.load(std::memory_order_acquire);
                            return hook_leaving.load(std::memory_order_acquire) && linux_tid_sleeping(rtid);
                        },
                        500ms));
#else
                    static_cast<void>(vehicle_sil::unit::eventually(
                        [&] { return hook_leaving.load(std::memory_order_acquire); }, 200ms));
                    {
                        std::unique_lock lk(sync_m);
                        sync_cv.wait_for(lk, 20ms, [&] { return release_peers; });
                    }
#endif
                    agent_transport.reset();
                    finisher_done.store(true, std::memory_order_release);
                    {
                        const std::lock_guard lk(sync_m);
                        release_peers = true;
                    }
                    sync_cv.notify_all();
                });
                hook_leaving.store(true, std::memory_order_release);
            };
        }

        RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
        RunOutcome outcome = planned_outcome(plan);
        outcome.participants[0].manual = true;
        RunOutput output(ctx);
        RunControl control(ctx, output);
        control_ptr = &control;
        RunSamples samples({"Diag"}, {});
        samples.tap(control.hub(), 10ms, [] { return SimTime{}; }, false);
        RunCanRecorder can_recorder;
        RunParticipants participants(ctx, output, outcome, plan.base);
        RunFaultSimulator fault_sim(ctx, output);
        RunNotes notes(ctx, participants);
        RunScenario scenario(ctx, output, control, samples, can_recorder);
        RunRecorder recorder(ctx, control, samples, can_recorder);
        RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, samples, participants,
                       fault_sim, outcome);

        vehicle_sil::unit::InProcessRegistry registry;
        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = registry.uri;
        ctrlOpts.required_participants = {"Diag"};
        ctrlOpts.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        ctrlOpts.autonomous_participants = true;
        SimulationController controller(ctrlOpts);
        controller_ptr = &controller;
        controller.guard_from(SimTime{});
        control_silkit::HubTransport transport(control.hub(), controller.runtime());
        transport_ptr = &transport;
        controller.set_start_window([&](const StartWindow& w) { start.window(transport, controller, w); });
        attach_controller(controls.time(), controller, 10, std::nullopt);

        ParticipantRuntimeOptions peerOpts;
        peerOpts.participant_name = "Diag";
        peerOpts.registry_uri = registry.uri;
        peerOpts.lifecycle_mode = LifecycleMode::Autonomous;
        peerOpts.virtual_time = VirtualTimeOptions{10ms, std::nullopt};
        peerOpts.wait_for_controller_ready = "SimulationController";
        ParticipantRuntime peer(peerOpts);
        control::Agent agent;
        double sig = 42.0;
        agent.output("sig", &sig);
        peer.set_step_handler([&](SimTime now, SimDuration) {
            agent.on_step_begin(now);
            agent.on_step_end(now);
        });
        agent_transport = std::make_unique<control_silkit::AgentTransport>(
            agent, peer, control_silkit::AgentTransportOptions{.step = 10ms, .last_word_wait = 30ms});

        std::thread joiner([&] {
            try
            {
                peer.start(vehicle_sil::test::scaled_timeout(30s));
            }
            catch (const std::exception&)
            {
            }
        });
        struct TransportEndGuard
        {
            std::mutex& sync_m;
            std::condition_variable& sync_cv;
            bool& release_hub;
            bool& release_peers;
            std::thread& hub_holder;
            std::thread& peers_holder;
            std::thread& finisher;
            RunSamples& samples;
            ParticipantRuntime& peer;
            std::thread& joiner;
            std::unique_ptr<control_silkit::AgentTransport>& transport;
            ~TransportEndGuard()
            {
                {
                    const std::lock_guard lk(sync_m);
                    release_hub = true;
                    release_peers = true;
                }
                sync_cv.notify_all();
                if (finisher.joinable())
                {
                    finisher.join();
                }
                if (peers_holder.joinable())
                {
                    peers_holder.join();
                }
                if (hub_holder.joinable())
                {
                    hub_holder.join();
                }
                samples.untap();
                peer.request_stop("done");
                if (joiner.joinable())
                {
                    joiner.join();
                }
                transport.reset();
                peer.stop("done");
            }
        } guard{sync_m, sync_cv, release_hub, release_peers, hub_holder, peers_holder, finisher, samples, peer,
                joiner, agent_transport};

        const bool ok = start.wait_for_start(controller, transport);
        if (finisher.joinable())
        {
            finisher.join();
        }
        if (peers_holder.joinable())
        {
            peers_holder.join();
        }
        if (hub_holder.joinable())
        {
            hub_holder.join();
        }

        if (end_mode == 0 || end_mode == 1)
        {
            CHECK(!ok);
            CHECK(controls.phase() != Phase::Running);
            CHECK_EQ(outcome.participants[0].startup_connection_id, control::ConnectionId{0});
            CHECK(!outcome.participants[0].initial_sample.has_value());
            CHECK(controller.is_peer_required_running("Diag"));
            CHECK(outcome.end.failed_participant == std::string("Diag"));
            if (end_mode == 1)
            {
                CHECK(ended_published_while_startup_required.load(std::memory_order_acquire));
            }
        }
        else if (end_mode == 2)
        {
            CHECK(finisher_done.load(std::memory_order_acquire));
            // Startup MUST NEVER commit H != 0 if LinkState::Ended was already published while the
            // startup obligation (must_stay_running == true) was still uncommitted.
            CHECK(!(ok && ended_published_while_startup_required.load(std::memory_order_acquire)));
            if (ok)
            {
                CHECK_EQ(outcome.participants[0].startup_connection_id, target_h);
                CHECK(!controller.is_peer_required_running("Diag"));
                CHECK(vehicle_sil::unit::eventually(
                    [&] {
                        const auto info = transport.link("Diag");
                        return info.has_value() && info->state == control_silkit::LinkState::Ended;
                    },
                    vehicle_sil::test::scaled_timeout(10s)));
                controller.stop("done");
            }
            else
            {
                CHECK_EQ(outcome.participants[0].startup_connection_id, control::ConnectionId{0});
                CHECK(controller.is_peer_required_running("Diag"));
            }
        }
        else
        {
            CHECK(ok);
            CHECK(controls.phase() == Phase::Running);
            CHECK(outcome.participants[0].startup_connection_id != 0);
            CHECK(!controller.is_peer_required_running("Diag"));

            // Final-word termination without sample immediately after startup commit: handled as
            // post-startup optional departure without failing the controller.
            agent_transport.reset();
            CHECK(vehicle_sil::unit::eventually(
                [&] {
                    const auto info = transport.link("Diag");
                    return info.has_value() && info->state == control_silkit::LinkState::Ended;
                },
                vehicle_sil::test::scaled_timeout(10s)));
            peer.stop("post-commit optional exit");
            CHECK(controller.runtime().wait_for_peer(
                "Diag", [](const PeerStatus& s) { return s.state == orch::ParticipantState::Shutdown; },
                vehicle_sil::test::scaled_timeout(30s)));
            CHECK(!controller.failed_participant().has_value());
            controller.stop("done");
        }
    }

    // 3c. Child process exit race at startup commit boundary while Hub connection H and SIL Kit
    //     PeerStatus("Diag") are still Connected/Running: startup commit rejects with H == 0,
    //     records ExitedBeforeStart, and leaves must_stay_running untouched.
    {
        StartBoundaryDirectory dir;
        const fs::path pid_file = dir.path / "diag_race.pid";
        IndividualInitialStartInput in = make_initial_input(dir.path, dir.path, /*required_flag=*/false);
        in.effective_participant.command = {VEHICLE_SIL_PROCESS_HELPER, "--pid-file",
                                            process::utf8_from_path(pid_file), "--on-stop", "7", "--sleep-ms",
                                            "600000"};
        RunChoices choices;
        choices.start_paused = true;
        const RunPlan plan = plan_individual_initial_run(std::move(in), choices);

        StopRequests stops;
        RunControls controls(stops, /*start_paused=*/true, {}, /*scenario=*/false);
        controls.set_time_lock({});
        long child_pid = 0;
        RunObservers observers;
        observers.before_startup_commit = [&] {
            CHECK(child_pid > 0);
#ifdef _WIN32
            HANDLE h = OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE, FALSE, static_cast<DWORD>(child_pid));
            CHECK(h != nullptr);
            CHECK(TerminateProcess(h, 7) != 0);
            CHECK(WaitForSingleObject(h, static_cast<DWORD>(vehicle_sil::test::scaled_timeout(30s).count())) ==
                  WAIT_OBJECT_0);
            CloseHandle(h);
#else
            CHECK(::kill(static_cast<pid_t>(child_pid), SIGTERM) == 0);
            CHECK(vehicle_sil::test::wait_gone(child_pid, 30s));
#endif
        };

        RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
        RunOutcome outcome = planned_outcome(plan);
        RunOutput output(ctx);
        RunControl control(ctx, output);
        RunSamples samples({"Diag"}, {});
        samples.tap(control.hub(), 10ms, [] { return SimTime{}; }, false);
        RunCanRecorder can_recorder;
        RunParticipants participants(ctx, output, outcome, plan.base);
        RunFaultSimulator fault_sim(ctx, output);
        RunNotes notes(ctx, participants);
        RunScenario scenario(ctx, output, control, samples, can_recorder);
        RunRecorder recorder(ctx, control, samples, can_recorder);
        RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, samples, participants,
                       fault_sim, outcome);

        vehicle_sil::unit::InProcessRegistry registry;
        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = registry.uri;
        ctrlOpts.required_participants = {"Diag"};
        ctrlOpts.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        ctrlOpts.autonomous_participants = true;
        SimulationController controller(ctrlOpts);
        controller.guard_from(SimTime{});
        control_silkit::HubTransport transport(control.hub(), controller.runtime());
        controller.set_start_window([&](const StartWindow& w) { start.window(transport, controller, w); });
        attach_controller(controls.time(), controller, 10, std::nullopt);

        CHECK(participants.start_children(registry.uri, RunParticipants::Which::Others));
        child_pid = vehicle_sil::test::read_pid(process::utf8_from_path(pid_file), 20s);
        CHECK(child_pid > 0);

        ParticipantRuntimeOptions peerOpts;
        peerOpts.participant_name = "Diag";
        peerOpts.registry_uri = registry.uri;
        peerOpts.lifecycle_mode = LifecycleMode::Autonomous;
        peerOpts.virtual_time = VirtualTimeOptions{10ms, std::nullopt};
        peerOpts.wait_for_controller_ready = "SimulationController";
        ParticipantRuntime peer(peerOpts);
        control::Agent agent;
        double sig = 42.0;
        agent.output("sig", &sig);
        peer.set_step_handler([&](SimTime now, SimDuration) {
            agent.on_step_begin(now);
            agent.on_step_end(now);
        });
        auto agent_transport = std::make_unique<control_silkit::AgentTransport>(
            agent, peer, control_silkit::AgentTransportOptions{.step = 10ms, .last_word_wait = 200ms});
        std::thread joiner([&] {
            try
            {
                peer.start(vehicle_sil::test::scaled_timeout(30s));
            }
            catch (const std::exception&)
            {
            }
        });
        struct ChildRaceGuard
        {
            RunSamples& samples;
            RunParticipants& participants;
            ParticipantRuntime& peer;
            std::thread& joiner;
            std::unique_ptr<control_silkit::AgentTransport>& transport;
            ~ChildRaceGuard()
            {
                samples.untap();
                std::exception_ptr end_err;
                participants.end_children(false, 0, end_err);
                peer.request_stop("done");
                if (joiner.joinable())
                {
                    joiner.join();
                }
                transport.reset();
                peer.stop("done");
            }
        } guard{samples, participants, peer, joiner, agent_transport};

        CHECK(!start.wait_for_start(controller, transport));
        CHECK(controls.phase() != Phase::Running);
        CHECK_EQ(outcome.participants[0].startup_connection_id, control::ConnectionId{0});
        CHECK(!outcome.participants[0].initial_sample.has_value());
        CHECK(outcome.participants[0].ending == Ending::ExitedBeforeStart);
        CHECK(controller.is_peer_required_running("Diag"));
    }

    // 3d. Child OS process exits (code 7) WHILE RunStart is already blocked waiting to acquire
    //     HubTransport's handler_mutex (e.g. behind an in-flight receive handler) and SIL Kit
    //     Transport/Peer departure notifications have not arrived yet: the final non-blocking
    //     poll_child_exit_now(0) inside (handler_mutex, Hub::mutex_) right before
    //     commit_startup_peer_obligation MUST detect the exited child and reject startup
    //     (0 false successes, startup_connection_id == 0, Ending::ExitedBeforeStart).
    {
#ifdef __linux__
        const auto linux_tid_sleeping = [](long tid) -> bool {
            if (tid <= 0)
            {
                return false;
            }
            std::ifstream stat_in("/proc/self/task/" + std::to_string(tid) + "/stat");
            std::string line;
            if (!std::getline(stat_in, line))
            {
                return false;
            }
            const std::size_t rparen = line.rfind(')');
            return rparen != std::string::npos && rparen + 2 < line.size() && line[rparen + 2] == 'S';
        };
#endif
        StartBoundaryDirectory dir;
        const fs::path pid_file = dir.path / "diag_handler_wait_race.pid";
        IndividualInitialStartInput in = make_initial_input(dir.path, dir.path, /*required_flag=*/false);
        in.effective_participant.command = {VEHICLE_SIL_PROCESS_HELPER, "--pid-file",
                                            process::utf8_from_path(pid_file), "--on-stop", "7", "--sleep-ms",
                                            "600000"};
        RunChoices choices;
        choices.start_paused = true;
        const RunPlan plan = plan_individual_initial_run(std::move(in), choices);

        StopRequests stops;
        RunControls controls(stops, /*start_paused=*/true, {}, /*scenario=*/false);
        controls.set_time_lock({});

        long child_pid = 0;
        std::mutex sync_m;
        std::condition_variable sync_cv;
        bool handler_held = false;
        bool release_handler = false;
        std::atomic<bool> hook_leaving{false};
        std::atomic<bool> child_terminated_while_waiting_on_handler{false};
        [[maybe_unused]] std::atomic<long> runner_tid{0};
        std::thread handler_holder;
        std::thread killer;
        control_silkit::HubTransport* transport_ptr = nullptr;

        RunObservers observers;
        observers.before_startup_commit = [&] {
            CHECK(child_pid > 0);
#ifdef __linux__
            runner_tid.store(static_cast<long>(::syscall(SYS_gettid)), std::memory_order_release);
#endif
            handler_holder = std::thread([&] {
                const bool held = transport_ptr->with_ready_link(
                    "Diag", 0, [&](control::ConnectionId, std::string_view) {
                        std::unique_lock lk(sync_m);
                        handler_held = true;
                        sync_cv.notify_all();
                        sync_cv.wait_for(lk, vehicle_sil::test::scaled_timeout(10s),
                                         [&] { return release_handler; });
                    });
                CHECK(held);
            });
            {
                std::unique_lock lk(sync_m);
                sync_cv.wait(lk, [&] { return handler_held; });
            }
            killer = std::thread([&] {
#ifdef __linux__
                CHECK(vehicle_sil::unit::eventually(
                    [&] {
                        const long rtid = runner_tid.load(std::memory_order_acquire);
                        return hook_leaving.load(std::memory_order_acquire) && linux_tid_sleeping(rtid);
                    },
                    vehicle_sil::test::scaled_timeout(5s)));
#else
                CHECK(vehicle_sil::unit::eventually(
                    [&] { return hook_leaving.load(std::memory_order_acquire); },
                    vehicle_sil::test::scaled_timeout(5s)));
                {
                    std::unique_lock lk(sync_m);
                    sync_cv.wait_for(lk, 30ms, [&] { return release_handler; });
                }
#endif
                // Terminate child OS process (exit 7) ONLY AFTER RunStart has already passed its
                // pre-lock checks and is blocked waiting to acquire HubTransport::handler_mutex,
                // while both HubTransport and SIL Kit PeerStatus("Diag") stay Connected/Running!
#ifdef _WIN32
                HANDLE h = OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE, FALSE, static_cast<DWORD>(child_pid));
                CHECK(h != nullptr);
                CHECK(TerminateProcess(h, 7) != 0);
                CHECK(WaitForSingleObject(h, static_cast<DWORD>(vehicle_sil::test::scaled_timeout(30s).count())) ==
                      WAIT_OBJECT_0);
                CloseHandle(h);
#else
                CHECK(::kill(static_cast<pid_t>(child_pid), SIGTERM) == 0);
                CHECK(vehicle_sil::test::wait_gone(child_pid, 30s));
#endif
                child_terminated_while_waiting_on_handler.store(true, std::memory_order_release);
                {
                    const std::lock_guard lk(sync_m);
                    release_handler = true;
                }
                sync_cv.notify_all();
            });
            hook_leaving.store(true, std::memory_order_release);
        };

        RunContext ctx{plan.config(), plan.check, plan, observers, nullptr, nullptr, controls, controls.time()};
        RunOutcome outcome = planned_outcome(plan);
        RunOutput output(ctx);
        RunControl control(ctx, output);
        RunSamples samples({"Diag"}, {});
        samples.tap(control.hub(), 10ms, [] { return SimTime{}; }, false);
        RunCanRecorder can_recorder;
        RunParticipants participants(ctx, output, outcome, plan.base);
        RunFaultSimulator fault_sim(ctx, output);
        RunNotes notes(ctx, participants);
        RunScenario scenario(ctx, output, control, samples, can_recorder);
        RunRecorder recorder(ctx, control, samples, can_recorder);
        RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, samples, participants,
                       fault_sim, outcome);

        vehicle_sil::unit::InProcessRegistry registry;
        SimulationControllerOptions ctrlOpts;
        ctrlOpts.registry_uri = registry.uri;
        ctrlOpts.required_participants = {"Diag"};
        ctrlOpts.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
        ctrlOpts.autonomous_participants = true;
        SimulationController controller(ctrlOpts);
        controller.guard_from(SimTime{});
        control_silkit::HubTransport transport(control.hub(), controller.runtime());
        transport_ptr = &transport;
        controller.set_start_window([&](const StartWindow& w) { start.window(transport, controller, w); });
        attach_controller(controls.time(), controller, 10, std::nullopt);

        CHECK(participants.start_children(registry.uri, RunParticipants::Which::Others));
        child_pid = vehicle_sil::test::read_pid(process::utf8_from_path(pid_file), 20s);
        CHECK(child_pid > 0);

        ParticipantRuntimeOptions peerOpts;
        peerOpts.participant_name = "Diag";
        peerOpts.registry_uri = registry.uri;
        peerOpts.lifecycle_mode = LifecycleMode::Autonomous;
        peerOpts.virtual_time = VirtualTimeOptions{10ms, std::nullopt};
        peerOpts.wait_for_controller_ready = "SimulationController";
        ParticipantRuntime peer(peerOpts);
        control::Agent agent;
        double sig = 42.0;
        agent.output("sig", &sig);
        peer.set_step_handler([&](SimTime now, SimDuration) {
            agent.on_step_begin(now);
            agent.on_step_end(now);
        });
        auto agent_transport = std::make_unique<control_silkit::AgentTransport>(
            agent, peer, control_silkit::AgentTransportOptions{.step = 10ms, .last_word_wait = 30ms});
        std::thread joiner([&] {
            try
            {
                peer.start(vehicle_sil::test::scaled_timeout(30s));
            }
            catch (const std::exception&)
            {
            }
        });
        struct HandlerWaitChildGuard
        {
            std::mutex& sync_m;
            std::condition_variable& sync_cv;
            bool& release_handler;
            std::thread& killer;
            std::thread& handler_holder;
            RunSamples& samples;
            RunParticipants& participants;
            ParticipantRuntime& peer;
            std::thread& joiner;
            std::unique_ptr<control_silkit::AgentTransport>& transport;
            ~HandlerWaitChildGuard()
            {
                {
                    const std::lock_guard lk(sync_m);
                    release_handler = true;
                }
                sync_cv.notify_all();
                if (killer.joinable())
                {
                    killer.join();
                }
                if (handler_holder.joinable())
                {
                    handler_holder.join();
                }
                samples.untap();
                std::exception_ptr end_err;
                participants.end_children(false, 0, end_err);
                peer.request_stop("done");
                if (joiner.joinable())
                {
                    joiner.join();
                }
                transport.reset();
                peer.stop("done");
            }
        } guard{sync_m, sync_cv, release_handler, killer, handler_holder, samples, participants, peer, joiner,
                agent_transport};

        CHECK(!start.wait_for_start(controller, transport));
        if (killer.joinable())
        {
            killer.join();
        }
        if (handler_holder.joinable())
        {
            handler_holder.join();
        }
        CHECK(child_terminated_while_waiting_on_handler.load(std::memory_order_acquire));
        CHECK(controls.phase() != Phase::Running);
        CHECK_EQ(outcome.participants[0].startup_connection_id, control::ConnectionId{0});
        CHECK(!outcome.participants[0].initial_sample.has_value());
        CHECK(outcome.participants[0].ending == Ending::ExitedBeforeStart);
        CHECK(controller.is_peer_required_running("Diag"));
    }

    // 3e. Startup failure determination precedes late global Stop across connection invalidation,
    //     Core TargetAlreadyLeft, and child OS exit, while genuine Stop-first inside the commit
    //     window still interrupts cleanly and a subsequent fresh Run recovers at (0 ns, seq 1).
    {
#ifdef __linux__
        const auto linux_tid_sleeping = [](long tid) -> bool {
            if (tid <= 0)
            {
                return false;
            }
            std::ifstream stat_in("/proc/self/task/" + std::to_string(tid) + "/stat");
            std::string line;
            if (!std::getline(stat_in, line))
            {
                return false;
            }
            const std::size_t rparen = line.rfind(')');
            return rparen != std::string::npos && rparen + 2 < line.size() && line[rparen + 2] == 'S';
        };
#endif
        struct FailureCountingEvents final : RunEvents
        {
            std::function<void()> on_child_ended{};
            int failed_events = 0;
            std::string last_reason{};
            void registry(const std::string&) override {}
            void control_server(const std::string&, bool, bool) override {}
            void participant(const std::string&, ParticipantState) override {}
            void participant_not_started(const std::string&, const std::string&) override {}
            void participant_failed(const std::string& name, std::string_view reason, const std::string&) override
            {
                if (name == "Diag")
                {
                    ++failed_events;
                    last_reason = std::string(reason);
                }
            }
            void participant_started(const std::string&, long, const std::vector<std::string>&,
                                     const std::string&) override
            {
            }
            void participant_ended(const std::string&, const process::ExitStatus&) override
            {
                if (on_child_ended)
                {
                    on_child_ended();
                }
            }
            void participant_manual(const std::string&, const std::vector<std::string>&, const std::string&,
                                    const std::string&,
                                    const std::vector<std::pair<std::string, std::string>>&) override
            {
            }
            void control_link(const std::string&, std::string_view, std::optional<std::size_t>,
                              std::optional<int>) override
            {
            }
            void scenario_step(const scenario::ScenarioStepRun&) override {}
            void log(const std::string&, const std::string&) override {}
            void can_status(std::string_view, const std::vector<std::string>&) override {}
            void can_batch(const std::vector<std::string>&, std::span<const CapturedCanFrame>) override {}
            void can_dropped(const std::vector<std::pair<std::string, std::uint64_t>>&,
                             const std::vector<std::pair<std::string, std::uint64_t>>&) override
            {
            }
            void outside(const std::string&, std::uint64_t, std::uint64_t) override {}
            void finding(const std::string&, const config::Finding&) override {}
            void time(const TimeEvent&) override {}
            std::size_t waiting_events() const override { return 0; }
        };

        // Modes:
        //  0: Hub connection invalidated FIRST while RunStart blocks on handler_mutex,
        //     then late global Stop arrives -> Failed ("Diag", participant-failed), NOT Stopped.
        //  1: SIL Kit peer leaves (Core TargetAlreadyLeft) FIRST while RunStart blocks on peers_mutex_,
        //     then late global Stop arrives -> Failed ("Diag", participant-failed).
        //  2: Child OS process exits 7 FIRST while RunStart blocks on handler_mutex,
        //     and late global Stop arrives as ChildExited is processed -> Failed ("Diag", ended-before-start).
        //  3: Child OS process exits 7 FIRST while RunStart blocks on Hub::mutex_ (S2),
        //     and global Stop arrives BEFORE Hub::mutex_ is released -> Failed ("Diag", ended-before-start).
        //  4: SIL Kit peer leaves cleanly (Core TargetAlreadyLeft) before with_live_connection (S3b),
        //     and global Stop arrives WITHOUT holding peers_mutex_ -> Failed ("Diag", participant-failed).
        //  5: Genuine global Stop arrives while RunStart blocks on peers_mutex_ with
        //     Diag still live & Running -> Stopped (0 errors, failed_participant empty).
        //  6: Next fresh Run recovery -> succeeds cleanly at (0 ns, seq 1).
        //  7: Controller Core failure before entering with_gate (!gate_entered) followed by global
        //     Stop -> Failed ("Diag", participant-failed), never misclassified as Stopped.
        //  8: Controller Core failure after entering with_gate (while RunStart blocks on Hub::mutex_)
        //     followed by global Stop -> Failed ("Diag", participant-failed), never misclassified as
        //     Stopped.
        for (const int mode : {0, 1, 2, 3, 4, 5, 6, 7, 8})
        {
            const bool spawns_helper = (mode == 2 || mode == 3);
            StartBoundaryDirectory dir;
            const fs::path pid_file = dir.path / ("diag_mode_" + std::to_string(mode) + ".pid");
            IndividualInitialStartInput in = make_initial_input(dir.path, dir.path, /*required_flag=*/false);
            if (spawns_helper)
            {
                in.effective_participant.command = {VEHICLE_SIL_PROCESS_HELPER, "--pid-file",
                                                    process::utf8_from_path(pid_file), "--on-stop", "7",
                                                    "--sleep-ms", "600000"};
            }
            RunChoices choices;
            choices.start_paused = true;
            const RunPlan plan = plan_individual_initial_run(std::move(in), choices);

            FailureCountingEvents events;
            StopRequests stops;
            if (mode == 2)
            {
                events.on_child_ended = [&] { stops.request(stop_source::kStopCommand); };
            }
            RunControls controls(stops, /*start_paused=*/true, {}, /*scenario=*/false);
            controls.set_time_lock({});

            long child_pid = 0;
            std::mutex sync_m;
            std::condition_variable sync_cv;
            bool lock_held = false;
            bool release_lock = false;
            std::atomic<bool> hook_leaving{false};
            [[maybe_unused]] std::atomic<long> runner_tid{0};
            std::thread lock_holder;
            std::thread worker;
            control_silkit::HubTransport* transport_ptr = nullptr;
            SimulationController* controller_ptr = nullptr;
            ParticipantRuntime* peer_ptr = nullptr;
            std::thread* joiner_ptr = nullptr;
            control::Hub* hub_ptr = nullptr;

            const auto wait_runner_blocked = [&] {
#ifdef __linux__
                CHECK(vehicle_sil::unit::eventually(
                    [&] {
                        const long rtid = runner_tid.load(std::memory_order_acquire);
                        return hook_leaving.load(std::memory_order_acquire) && linux_tid_sleeping(rtid);
                    },
                    vehicle_sil::test::scaled_timeout(5s)));
#else
                CHECK(vehicle_sil::unit::eventually(
                    [&] { return hook_leaving.load(std::memory_order_acquire); },
                    vehicle_sil::test::scaled_timeout(5s)));
                std::unique_lock lk(sync_m);
                sync_cv.wait_for(lk, vehicle_sil::test::scaled_timeout(std::chrono::milliseconds(50)),
                                 [&] { return release_lock; });
#endif
            };

            const auto terminate_child_exit7 = [&] {
#ifdef _WIN32
                HANDLE h = OpenProcess(PROCESS_TERMINATE | SYNCHRONIZE, FALSE, static_cast<DWORD>(child_pid));
                CHECK(h != nullptr);
                CHECK(TerminateProcess(h, 7) != 0);
                CHECK(WaitForSingleObject(h, static_cast<DWORD>(vehicle_sil::test::scaled_timeout(30s).count())) ==
                      WAIT_OBJECT_0);
                CloseHandle(h);
#else
                CHECK(::kill(static_cast<pid_t>(child_pid), SIGTERM) == 0);
                CHECK(vehicle_sil::test::wait_gone(child_pid, 30s));
#endif
            };

            RunObservers observers;
            observers.before_startup_commit = [&] {
                if (mode == 6)
                {
                    return;
                }
#ifdef __linux__
                runner_tid.store(static_cast<long>(::syscall(SYS_gettid)), std::memory_order_release);
#endif
                if (mode == 0 || mode == 2)
                {
                    const auto latest = hub_ptr->latest_of({"Diag"});
                    CHECK(!latest.empty() && latest.front().connection_id != 0);
                    const control::ConnectionId live_h = latest.front().connection_id;

                    lock_holder = std::thread([&] {
                        const bool held = transport_ptr->with_ready_link(
                            "Diag", 0, [&](control::ConnectionId, std::string_view) {
                                std::unique_lock lk(sync_m);
                                lock_held = true;
                                sync_cv.notify_all();
                                sync_cv.wait_for(lk, vehicle_sil::test::scaled_timeout(10s),
                                                 [&] { return release_lock; });
                            });
                        CHECK(held);
                    });
                    {
                        std::unique_lock lk(sync_m);
                        sync_cv.wait(lk, [&] { return lock_held; });
                    }
                    worker = std::thread([&, live_h] {
                        wait_runner_blocked();
                        if (mode == 0)
                        {
                            hub_ptr->agent_disconnected(live_h);
                            stops.request(stop_source::kStopCommand);
                        }
                        else
                        {
                            terminate_child_exit7();
                        }
                        {
                            const std::lock_guard lk(sync_m);
                            release_lock = true;
                        }
                        sync_cv.notify_all();
                    });
                    hook_leaving.store(true, std::memory_order_release);
                    return;
                }
                if (mode == 7)
                {
                    controller_ptr->runtime().report_failure("injected controller failure before gate");
                    CHECK(vehicle_sil::unit::eventually(
                        [&] { return controller_ptr->runtime().state() != orch::ParticipantState::Running; },
                        vehicle_sil::test::scaled_timeout(5s)));
                    stops.request(stop_source::kStopCommand);
                    return;
                }
                if (mode == 3 || mode == 4 || mode == 8)
                {
                    const auto latest = hub_ptr->latest_of({"Diag"});
                    CHECK(!latest.empty() && latest.front().connection_id != 0);
                    const control::ConnectionId live_h = latest.front().connection_id;
                    const std::string live_inc = latest.front().incarnation;
                    if (mode == 4)
                    {
                        peer_ptr->request_stop("depart");
                        if (joiner_ptr->joinable())
                        {
                            joiner_ptr->join();
                        }
                        peer_ptr->stop("depart");
                        CHECK(vehicle_sil::unit::eventually(
                            [&] { return has_finished(controller_ptr->runtime().peer_status("Diag")); },
                            vehicle_sil::test::scaled_timeout(5s)));
                    }
                    lock_holder = std::thread([&, live_h, live_inc] {
                        const bool held = hub_ptr->with_live_connection("Diag", live_h, live_inc, [&] {
                            std::unique_lock lk(sync_m);
                            lock_held = true;
                            sync_cv.notify_all();
                            sync_cv.wait_for(lk, vehicle_sil::test::scaled_timeout(10s),
                                             [&] { return release_lock; });
                        });
                        CHECK(held);
                    });
                    {
                        std::unique_lock lk(sync_m);
                        sync_cv.wait(lk, [&] { return lock_held; });
                    }
                    worker = std::thread([&] {
                        wait_runner_blocked();
                        if (mode == 3)
                        {
                            terminate_child_exit7();
                        }
                        else if (mode == 8)
                        {
                            controller_ptr->runtime().report_failure("injected controller failure inside gate");
                        }
                        stops.request(stop_source::kStopCommand);
                        {
                            const std::lock_guard lk(sync_m);
                            release_lock = true;
                        }
                        sync_cv.notify_all();
                    });
                    hook_leaving.store(true, std::memory_order_release);
                    return;
                }
                if (mode == 1)
                {
                    peer_ptr->request_stop("depart");
                    if (joiner_ptr->joinable())
                    {
                        joiner_ptr->join();
                    }
                    peer_ptr->stop("depart");
                    CHECK(vehicle_sil::unit::eventually(
                        [&] { return has_finished(controller_ptr->runtime().peer_status("Diag")); },
                        vehicle_sil::test::scaled_timeout(5s)));
                }
                // Modes 1 and 3 share the exact post-L538 continuation while blocked on peers_mutex_.
                lock_holder = std::thread([&] {
                    static_cast<void>(controller_ptr->runtime().wait_for_peer(
                        "Diag",
                        [&](const PeerStatus&) {
                            {
                                const std::lock_guard lk(sync_m);
                                lock_held = true;
                            }
                            sync_cv.notify_all();
                            std::unique_lock lk(sync_m);
                            sync_cv.wait_for(lk, vehicle_sil::test::scaled_timeout(10s),
                                             [&] { return release_lock; });
                            return true;
                        },
                        vehicle_sil::test::scaled_timeout(10s)));
                });
                {
                    std::unique_lock lk(sync_m);
                    sync_cv.wait(lk, [&] { return lock_held; });
                }
                worker = std::thread([&] {
                    wait_runner_blocked();
                    stops.request(stop_source::kStopCommand);
                    {
                        const std::lock_guard lk(sync_m);
                        release_lock = true;
                    }
                    sync_cv.notify_all();
                });
                hook_leaving.store(true, std::memory_order_release);
            };

            RunContext ctx{plan.config(), plan.check, plan, observers, &events, nullptr, controls, controls.time()};
            RunOutcome outcome = planned_outcome(plan);
            if (!spawns_helper)
            {
                outcome.participants[0].manual = true;
            }
            RunOutput output(ctx);
            RunControl control(ctx, output);
            hub_ptr = &control.hub();
            RunSamples samples({"Diag"}, {});
            samples.tap(control.hub(), 10ms, [] { return SimTime{}; }, false);
            RunCanRecorder can_recorder;
            RunParticipants participants(ctx, output, outcome, plan.base);
            RunFaultSimulator fault_sim(ctx, output);
            RunNotes notes(ctx, participants);
            RunScenario scenario(ctx, output, control, samples, can_recorder);
            RunRecorder recorder(ctx, control, samples, can_recorder);
            RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, samples, participants,
                           fault_sim, outcome);

            vehicle_sil::unit::InProcessRegistry registry;
            SimulationControllerOptions ctrlOpts;
            ctrlOpts.registry_uri = registry.uri;
            ctrlOpts.required_participants = {"Diag"};
            ctrlOpts.time_control = TimeControlOptions{.step = 10ms, .start_paused = true};
            ctrlOpts.autonomous_participants = true;
            SimulationController controller(ctrlOpts);
            controller_ptr = &controller;
            controller.guard_from(SimTime{});
            control_silkit::HubTransport transport(control.hub(), controller.runtime());
            transport_ptr = &transport;
            controller.set_start_window([&](const StartWindow& w) { start.window(transport, controller, w); });
            attach_controller(controls.time(), controller, 10, std::nullopt);

            if (spawns_helper)
            {
                CHECK(participants.start_children(registry.uri, RunParticipants::Which::Others));
                child_pid = vehicle_sil::test::read_pid(process::utf8_from_path(pid_file), 20s);
                CHECK(child_pid > 0);
            }

            ParticipantRuntimeOptions peerOpts;
            peerOpts.participant_name = "Diag";
            peerOpts.registry_uri = registry.uri;
            peerOpts.lifecycle_mode = LifecycleMode::Autonomous;
            peerOpts.virtual_time = VirtualTimeOptions{10ms, std::nullopt};
            peerOpts.wait_for_controller_ready = "SimulationController";
            ParticipantRuntime peer(peerOpts);
            peer_ptr = &peer;
            control::Agent agent;
            double sig = 42.0;
            agent.output("sig", &sig);
            peer.set_step_handler([&](SimTime now, SimDuration) {
                agent.on_step_begin(now);
                agent.on_step_end(now);
            });
            auto agent_transport = std::make_unique<control_silkit::AgentTransport>(
                agent, peer, control_silkit::AgentTransportOptions{.step = 10ms, .last_word_wait = 30ms});
            std::thread joiner([&] {
                try
                {
                    peer.start(vehicle_sil::test::scaled_timeout(30s));
                }
                catch (const std::exception&)
                {
                }
            });
            joiner_ptr = &joiner;

            struct LateStopRaceGuard
            {
                std::mutex& sync_m;
                std::condition_variable& sync_cv;
                bool& release_lock;
                std::thread& worker;
                std::thread& lock_holder;
                RunSamples& samples;
                RunParticipants& participants;
                ParticipantRuntime& peer;
                std::thread& joiner;
                std::unique_ptr<control_silkit::AgentTransport>& transport;
                ~LateStopRaceGuard()
                {
                    {
                        const std::lock_guard lk(sync_m);
                        release_lock = true;
                    }
                    sync_cv.notify_all();
                    if (worker.joinable())
                    {
                        worker.join();
                    }
                    if (lock_holder.joinable())
                    {
                        lock_holder.join();
                    }
                    samples.untap();
                    std::exception_ptr end_err;
                    participants.end_children(false, 0, end_err);
                    peer.request_stop("done");
                    if (joiner.joinable())
                    {
                        joiner.join();
                    }
                    transport.reset();
                    peer.stop("done");
                }
            } guard{sync_m, sync_cv, release_lock, worker, lock_holder, samples, participants, peer, joiner,
                    agent_transport};

            const bool ok = start.wait_for_start(controller, transport);
            if (worker.joinable())
            {
                worker.join();
            }
            if (lock_holder.joinable())
            {
                lock_holder.join();
            }
            if (mode == 6)
            {
                CHECK(ok);
                CHECK(controls.phase() == Phase::Running);
                CHECK(outcome.participants[0].startup_connection_id != 0);
                CHECK(outcome.participants[0].initial_sample.has_value());
                CHECK_EQ(outcome.participants[0].initial_sample->sequence, std::uint64_t{1});
                CHECK(outcome.end.failed_participant.empty());
                controller.stop("done");
            }
            else if (mode == 5)
            {
                CHECK(!ok);
                CHECK(controls.phase() != Phase::Running);
                CHECK_EQ(outcome.participants[0].startup_connection_id, control::ConnectionId{0});
                CHECK(!outcome.participants[0].initial_sample.has_value());
                CHECK(outcome.end.failed_participant.empty());
                CHECK(!outcome.end.interrupted_by.empty());
                CHECK(end_reason(outcome) == EndReason::Stopped);
                CHECK_EQ(events.failed_events, 0);
                const std::vector<Finding> findings = assess_run(outcome);
                CHECK(std::none_of(findings.begin(), findings.end(),
                                   [](const Finding& f) { return f.severity == Severity::Error; }));
            }
            else
            {
                CHECK(!ok);
                CHECK(controls.phase() != Phase::Running);
                CHECK_EQ(outcome.participants[0].startup_connection_id, control::ConnectionId{0});
                CHECK(!outcome.participants[0].initial_sample.has_value());
                CHECK(outcome.end.failed_participant == std::string("Diag"));
                CHECK(outcome.end.interrupted_by.empty());
                CHECK(end_reason(outcome) == EndReason::Failed);
                CHECK_EQ(events.failed_events, 1);
                if (spawns_helper)
                {
                    CHECK(outcome.participants[0].ending == Ending::ExitedBeforeStart);
                }
                const std::string expected_code = spawns_helper ? "ended-before-start" : "participant-failed";
                const std::vector<Finding> findings = assess_run(outcome);
                CHECK(std::any_of(findings.begin(), findings.end(), [&](const Finding& f) {
                    return f.severity == Severity::Error && f.code == expected_code && f.participant == "Diag";
                }));
            }
        }
    }
}
