// SPDX-License-Identifier: MIT
//
// Runtime tests of the runner library (without the launcher): start boundaries, scenario watch
// and completion, CAN recorder and live streaming, notes, socket directories, and start-catalog
// wiring. Pure assessment and logic tests live in test_run_assessment.cpp.

#include "run_support.hpp"
#include "run_controls_support.hpp"
#include "launch_test_util.hpp"

#include "vehicle_sil/runner/detail/run_detail.hpp"

#include "vehicle_sil/config/detail/check_words.hpp"
#include "vehicle_sil/runner/detail/run_close.hpp"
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
#include "silkit_test_util.hpp"

#include "vehicle_sil/control/hub.hpp"
#include "vehicle_sil/control/wire.hpp"
#include "vehicle_sil/control_silkit/agent_transport.hpp"
#include "vehicle_sil/control_silkit/hub_transport.hpp"
#include "vehicle_sil/core/participant_runtime.hpp"
#include "vehicle_sil/core/simulation_controller.hpp"
#include "vehicle_sil/scenario/timeline.hpp"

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
    RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, samples, participants, fault_sim, outcome);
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
            RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, samples, participants, fault_sim, outcome);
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
        RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, samples, participants, fault_sim, outcome);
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
        RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, samples, participants, fault_sim, outcome);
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
        RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, samples, participants, fault_sim, outcome);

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
        RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, samples, participants, fault_sim, outcome);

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
        RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, samples, participants, fault_sim, outcome);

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
    RunStart start(ctx, output, control, notes, scenario, recorder, can_recorder, samples, participants, fault_sim, outcome);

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
        RunControlsAccess::open_peer_op_intake(controls);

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
        RunControlsAccess::open_peer_op_intake(controls);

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
        RunControlsAccess::open_peer_op_intake(controls);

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
