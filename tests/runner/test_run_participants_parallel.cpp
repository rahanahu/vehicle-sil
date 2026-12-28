// SPDX-License-Identifier: MIT
//
// Bounded parallel participant startup and ChildOutputGate in libs/runner:
// - worker count bounds and POSIX sequential vs Windows parallel policy;
// - 6-worker out-of-order completion folded into strict configuration file order;
// - early child output lines (<= 64 buffered without blocking, > 64 parked on CV and woken by
//   release()) strictly ordered after `participant_started` without lock-order cycles;
// - required and bridge StartError cutoff, suppression of trailing disabled/manual entries, and
//   registration of already-started parallel children for cleanup;
// - unexpected exception safety (worker RAII join and ChildOutputGate::abandon() waking blocked
//   reader threads);
// - live POSIX main-thread start_children() preserving child lifetime (no premature PDEATHSIG).

#include "launch_test_util.hpp"
#include "test_timeout_scale.hpp"

#include "run_participants.hpp"
#include "vehicle_sil/ecu/executable.hpp"
#include "vehicle_sil/runner/detail/run_detail.hpp"
#include "vehicle_sil/runner/detail/run_words.hpp"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <memory>
#include <mutex>
#include <optional>
#include <random>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <utility>
#include <vector>

namespace fs = std::filesystem;
using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::config;
using namespace vehicle_sil::runner;
using vehicle_sil::config::test::check_text;
using vehicle_sil::runner::detail::RunContext;
using vehicle_sil::runner::detail::RunOutput;
using vehicle_sil::runner::detail::RunParticipants;

namespace {

struct ScratchDir
{
    fs::path path;
    ScratchDir()
    {
        do
        {
            path = fs::temp_directory_path() /
                   ("vehicle-sil-runner-par-" + std::to_string(std::random_device{}()));
        } while (!fs::create_directory(path));
    }
    ~ScratchDir()
    {
        std::error_code ignored;
        fs::remove_all(path, ignored);
    }
};

struct RecordedEvent
{
    std::string kind;
    std::string source;
    std::string detail;
};

class RecordingRunEvents final : public RunEvents
{
public:
    void registry(const std::string& uri) override { push("registry", "", uri); }
    void control_server(const std::string& address, bool, bool) override { push("control_server", "", address); }
    void participant(const std::string& name, ParticipantState state) override
    {
        std::string label = "other";
        switch (state)
        {
        case ParticipantState::Disabled:
            label = "disabled";
            break;
        case ParticipantState::NotStarted:
            label = "not_started";
            break;
        case ParticipantState::Started:
            label = "started";
            break;
        case ParticipantState::Manual:
            label = "manual";
            break;
        case ParticipantState::Joined:
            label = "joined";
            break;
        case ParticipantState::Failed:
            label = "failed";
            break;
        case ParticipantState::Ended:
            label = "ended";
            break;
        case ParticipantState::StopRequested:
            label = "stop_requested";
            break;
        case ParticipantState::Killed:
            label = "killed";
            break;
        }
        push("participant:" + label, name, "");
    }
    void participant_not_started(const std::string& name, const std::string& message) override
    {
        push("participant:not_started", name, message);
    }
    void participant_failed(const std::string& name, std::string_view reason_code, const std::string& message) override
    {
        push("participant:failed", name, std::string(reason_code) + ":" + message);
    }
    void participant_started(const std::string& name, long pid, const std::vector<std::string>&,
                             const std::string&) override
    {
        push("participant:started", name, std::to_string(pid));
    }
    void participant_ended(const std::string& name, const process::ExitStatus& status) override
    {
        push("participant:ended", name, std::to_string(status.code));
    }
    void participant_manual(const std::string& name, const std::vector<std::string>& command,
                            const std::string& working_directory, const std::string& command_line,
                            const std::vector<std::pair<std::string, std::string>>&) override
    {
        {
            const std::lock_guard<std::mutex> lock(mutex_);
            manual_events_.push_back(ManualEvent{name, command, working_directory, command_line});
        }
        push("participant:manual", name, command_line);
    }
    void control_link(const std::string& name, std::string_view state, std::optional<std::size_t>,
                      std::optional<int>) override
    {
        push("control_link", name, std::string(state));
    }
    void scenario_step(const scenario::ScenarioStepRun&) override {}
    void log(const std::string& source, const std::string& line) override { push("log", source, line); }
    void can_status(std::string_view, const std::vector<std::string>&) override {}
    void can_batch(const std::vector<std::string>&, std::span<const CapturedCanFrame>) override {}
    void can_dropped(const std::vector<std::pair<std::string, std::uint64_t>>&,
                     const std::vector<std::pair<std::string, std::uint64_t>>&) override
    {
    }
    void outside(const std::string& network, std::uint64_t to_out, std::uint64_t from_out) override
    {
        push("outside", network, std::to_string(to_out) + "/" + std::to_string(from_out));
    }
    void finding(const std::string&, const Finding& f) override { push("finding", f.participant, f.code); }
    void time(const TimeEvent&) override {}
    std::size_t waiting_events() const override { return 0; }

    struct ManualEvent
    {
        std::string name;
        std::vector<std::string> command;
        std::string working_directory;
        std::string command_line;
    };

    std::vector<RecordedEvent> snapshot() const
    {
        const std::lock_guard<std::mutex> lock(mutex_);
        return events_;
    }

    std::vector<ManualEvent> manual_snapshot() const
    {
        const std::lock_guard<std::mutex> lock(mutex_);
        return manual_events_;
    }

private:
    void push(std::string kind, std::string source, std::string detail_text)
    {
        const std::lock_guard<std::mutex> lock(mutex_);
        events_.push_back(RecordedEvent{std::move(kind), std::move(source), std::move(detail_text)});
    }

    mutable std::mutex mutex_;
    std::vector<RecordedEvent> events_;
    std::vector<ManualEvent> manual_events_;
};

/// Simulates process::Process ownership of a background reader thread: its destructor joins the
/// reader thread directly (without calling ChildOutputGate::abandon() itself), so any missing
/// release() or abandon() in production code would immediately surface as a hang in tests.
struct MockChild
{
    long pid = 0;
    std::thread reader;

    explicit MockChild(long child_pid) : pid(child_pid) {}
    MockChild(const MockChild&) = delete;
    MockChild& operator=(const MockChild&) = delete;

    ~MockChild()
    {
        if (reader.joinable())
        {
            reader.join();
        }
    }
};

ParticipantConfig make_ecu(const std::string& name, bool required = true, bool enabled = true, bool manual = false)
{
    ParticipantConfig p;
    p.name = name;
    p.required = required;
    p.enabled = enabled;
    p.manual = manual;
    p.describe = false;
    p.command = {"bin/" + name, "--uri", "{registry_uri}"};
    return p;
}

ParticipantResult make_checked_result(const fs::path& exe, ParticipantStatus status = ParticipantStatus::NotChecked)
{
    ParticipantResult r;
    r.status = status;
    r.executable = exe;
    return r;
}

void verify_logs_follow_started(const std::vector<RecordedEvent>& events)
{
    std::vector<std::string> started;
    for (const RecordedEvent& ev : events)
    {
        if (ev.kind == "participant:started")
        {
            started.push_back(ev.source);
        }
        else if (ev.kind == "log" && ev.source != runner::detail::kLauncherName)
        {
            CHECK(std::find(started.begin(), started.end(), ev.source) != started.end());
        }
    }
}

} // namespace

TEST_CASE(runner_parallel_start_worker_count_and_platform_policy)
{
    CHECK_EQ(runner::detail::start_worker_count(0, 16), std::size_t{0});
    CHECK_EQ(runner::detail::start_worker_count(1, 0), std::size_t{1});
    CHECK_EQ(runner::detail::start_worker_count(1, 16), std::size_t{1});
    CHECK_EQ(runner::detail::start_worker_count(8, 0), std::size_t{1});
    CHECK_EQ(runner::detail::start_worker_count(8, 1), std::size_t{1});
    CHECK_EQ(runner::detail::start_worker_count(8, 2), std::size_t{2});
    CHECK_EQ(runner::detail::start_worker_count(8, 4), std::size_t{4});
    CHECK_EQ(runner::detail::start_worker_count(3, 24), std::size_t{3});
    CHECK_EQ(runner::detail::start_worker_count(10, 24), runner::detail::kMaxStartConcurrency);
    CHECK_EQ(runner::detail::start_worker_count(64, 128), runner::detail::kMaxStartConcurrency);

#ifdef _WIN32
    CHECK(runner::detail::kPlatformAllowsParallelProcessStart);
#else
    CHECK(!runner::detail::kPlatformAllowsParallelProcessStart);
#endif

    // Sequential mode (`allow_parallel = false`) and single-task mode stay on the calling thread.
    std::vector<runner::detail::StartTask> tasks(6);
    for (std::size_t i = 0; i < tasks.size(); ++i)
    {
        tasks[i].participant_index = i;
        tasks[i].stops_on_failure = true;
    }
    const std::thread::id caller = std::this_thread::get_id();
    std::vector<std::size_t> visited;
    const runner::detail::StartTaskSpawner seq_spawner = [&](std::size_t task_idx, const runner::detail::StartTask&) -> long {
        CHECK(std::this_thread::get_id() == caller);
        visited.push_back(task_idx);
        return static_cast<long>(1000 + task_idx);
    };
    const std::vector<runner::detail::StartSlot> seq_slots = runner::detail::run_start_tasks(tasks, seq_spawner, false, 6);
    CHECK_EQ(visited.size(), tasks.size());
    for (std::size_t i = 0; i < tasks.size(); ++i)
    {
        CHECK_EQ(visited[i], i);
        CHECK(seq_slots[i].started);
        CHECK(!seq_slots[i].skipped);
        CHECK_EQ(seq_slots[i].pid, static_cast<long>(1000 + i));
    }

    visited.clear();
    const std::vector<runner::detail::StartTask> single{tasks.front()};
    const std::vector<runner::detail::StartSlot> single_slots = runner::detail::run_start_tasks(single, seq_spawner, true, 6);
    CHECK_EQ(visited.size(), std::size_t{1});
    CHECK(single_slots[0].started);
}

TEST_CASE(runner_parallel_six_workers_emit_events_in_configuration_order)
{
    ScratchDir dir;
    CheckReport check;
    check.file = "sim.yaml";
    check.config.emplace();

    // Mix disabled, manual, 8 managed ECUs, and 1 --connect bridge at the end via with_bridges().
    check.config->participants.push_back(make_ecu("Disabled0", true, false, false));
    check.participants.push_back(make_checked_result("", ParticipantStatus::Disabled));

    for (int i = 0; i < 4; ++i)
    {
        const std::string name = "Ecu" + std::to_string(i);
        check.config->participants.push_back(make_ecu(name));
        check.participants.push_back(make_checked_result(dir.path / name));
    }

    check.config->participants.push_back(make_ecu("ManualMid", true, true, true));
    check.participants.push_back(make_checked_result(dir.path / "ManualMid"));

    check.config->participants.push_back(make_ecu("DisabledMid", false, false, false));
    check.participants.push_back(make_checked_result("", ParticipantStatus::Disabled));

    for (int i = 4; i < 8; ++i)
    {
        const std::string name = "Ecu" + std::to_string(i);
        check.config->participants.push_back(make_ecu(name));
        check.participants.push_back(make_checked_result(dir.path / name));
    }

    NetworkOutside bridge_spec;
    bridge_spec.network = "CAN1";
    bridge_spec.target = "vcan0";
    bridge_spec.participant = "bridge.CAN1";
    bridge_spec.tool = "vehicle_sil_socketcan_bridge";
    bridge_spec.tool_path = dir.path / "vehicle_sil_socketcan_bridge";
    bridge_spec.arguments = std::vector<std::string>{"--interface", "vcan0"};
    check.outside.push_back(bridge_spec);

    const RunPlan plan = plan_run(check, nullptr, dir.path, RunChoices{});
    RunObservers observers;
    StopRequests stops;
    RunControls controls(stops);
    RecordingRunEvents events;
    RunContext ctx{plan.config(), plan.check, plan, observers, &events, nullptr, controls, controls.time()};
    RunOutcome outcome = planned_outcome(plan);
    RunOutput output(ctx);
    RunParticipants participants(ctx, output, outcome, plan.base);

    std::vector<std::unique_ptr<MockChild>> staged(plan.config().participants.size());
    std::vector<std::unique_ptr<MockChild>> claimed(plan.config().participants.size());

    // First: Bridges pass starts only bridge.CAN1 and emits its stats/log strictly after started.
    {
        const runner::detail::StartTaskSpawner bridge_spawn = [&](std::size_t, const runner::detail::StartTask& task) -> long {
            auto child = std::make_unique<MockChild>(9001);
            const auto gate = task.gate;
            child->reader = std::thread([gate] {
                gate->on_line("[bridge] stats silkit_to_ext=4 ext_from_devices=2");
                gate->on_line("bridge ready");
            });
            // Wait for reader to push early lines before returning from the worker callback.
            child->reader.join();
            const long pid = child->pid;
            staged[task.participant_index] = std::move(child);
            return pid;
        };
        const auto bridge_claim = [&](std::size_t, std::size_t participant_idx) {
            claimed[participant_idx] = std::move(staged[participant_idx]);
        };
        CHECK(participants.start_children_with("silkit://127.0.0.1:8500", RunParticipants::Which::Bridges,
                                               bridge_spawn, bridge_claim, true, 6));
    }

    // Check bridge started -> outside -> log order before any file participant starts.
    {
        const std::vector<RecordedEvent> bridge_events = events.snapshot();
        std::size_t started_pos = bridge_events.size();
        std::size_t outside_pos = bridge_events.size();
        std::size_t log_pos = bridge_events.size();
        for (std::size_t i = 0; i < bridge_events.size(); ++i)
        {
            if (bridge_events[i].kind == "participant:started" && bridge_events[i].source == "bridge.CAN1")
            {
                started_pos = i;
            }
            else if (bridge_events[i].kind == "outside" && bridge_events[i].source == "CAN1")
            {
                outside_pos = i;
            }
            else if (bridge_events[i].kind == "log" && bridge_events[i].source == "bridge.CAN1")
            {
                log_pos = i;
            }
        }
        CHECK(started_pos < outside_pos);
        CHECK(outside_pos < log_pos);
    }

    // Second: Others pass with 6 workers where even tasks wait for odd tasks to finish first,
    // forcing out-of-order completion across concurrent workers.
    std::atomic<std::size_t> in_flight{0};
    std::atomic<std::size_t> peak{0};
    std::mutex order_mutex;
    std::condition_variable order_cv;
    std::vector<bool> finished(8, false);
    std::atomic<bool> timed_out{false};

    const runner::detail::StartTaskSpawner others_spawn = [&](std::size_t task_idx, const runner::detail::StartTask& task) -> long {
        const std::size_t current = in_flight.fetch_add(1, std::memory_order_acq_rel) + 1;
        std::size_t observed = peak.load(std::memory_order_relaxed);
        while (current > observed && !peak.compare_exchange_weak(observed, current, std::memory_order_relaxed))
        {
        }

        if (task_idx % 2 == 0 && task_idx + 1 < 8)
        {
            std::unique_lock<std::mutex> lock(order_mutex);
            if (!order_cv.wait_for(lock, vehicle_sil::test::scaled_timeout(10s), [&] { return finished[task_idx + 1]; }))
            {
                timed_out.store(true);
            }
        }

        const long pid = static_cast<long>(2000 + task_idx);
        auto child = std::make_unique<MockChild>(pid);
        const auto gate = task.gate;
        const std::string banner = "boot-" + std::to_string(task_idx);
        child->reader = std::thread([gate, banner] { gate->on_line(banner); });
        staged[task.participant_index] = std::move(child);

        in_flight.fetch_sub(1, std::memory_order_acq_rel);
        {
            const std::lock_guard<std::mutex> lock(order_mutex);
            finished[task_idx] = true;
        }
        order_cv.notify_all();
        return pid;
    };
    const auto others_claim = [&](std::size_t, std::size_t participant_idx) {
        claimed[participant_idx] = std::move(staged[participant_idx]);
    };

    CHECK(participants.start_children_with("silkit://127.0.0.1:8500", RunParticipants::Which::Others, others_spawn,
                                           others_claim, true, 6));
    CHECK(!timed_out.load());
    CHECK(peak.load() >= std::size_t{2});
    CHECK(peak.load() <= runner::detail::kMaxStartConcurrency);

    // Join all mock reader threads so all lines are flushed.
    for (auto& c : claimed)
    {
        if (c && c->reader.joinable())
        {
            c->reader.join();
        }
    }

    const std::vector<RecordedEvent> all_events = events.snapshot();
    verify_logs_follow_started(all_events);

    // Extract lifecycle / launcher milestone order for Others (after bridge.CAN1).
    std::string milestones;
    for (const RecordedEvent& ev : all_events)
    {
        if (ev.source == "bridge.CAN1" || ev.source == "CAN1")
        {
            continue;
        }
        if (ev.kind == "log" && ev.source == runner::detail::kLauncherName &&
            ev.detail.rfind("starting bridge.CAN1:", 0) == 0)
        {
            continue;
        }
        if (ev.kind == "participant:started" || ev.kind == "participant:manual")
        {
            milestones += ev.kind + "(" + ev.source + ")\n";
        }
        else if (ev.kind == "log" && ev.source == runner::detail::kLauncherName &&
                 ev.detail.rfind("not starting Disabled", 0) == 0)
        {
            milestones += "launcher(" + ev.detail + ")\n";
        }
    }

    check_text(milestones,
               "launcher(not starting Disabled0: disabled)\n"
               "participant:started(Ecu0)\n"
               "participant:started(Ecu1)\n"
               "participant:started(Ecu2)\n"
               "participant:started(Ecu3)\n"
               "participant:manual(ManualMid)\n"
               "launcher(not starting DisabledMid: disabled)\n"
               "participant:started(Ecu4)\n"
               "participant:started(Ecu5)\n"
               "participant:started(Ecu6)\n"
               "participant:started(Ecu7)\n",
               "configuration order of disabled, manual, and started events");
}

TEST_CASE(runner_parallel_output_gate_buffers_up_to_64_lines_and_blocks_above_64_until_started)
{
    // 1. Direct ChildOutputGate boundary check: 64 lines return immediately without forwarding;
    //    the 65th line blocks until release(), then forwards in exact order after buffered lines.
    {
        std::mutex sink_mutex;
        std::vector<std::string> delivered;
        runner::detail::ChildOutputGate gate([&](std::string_view line) {
            const std::lock_guard<std::mutex> lock(sink_mutex);
            delivered.emplace_back(line);
        });

        for (std::size_t i = 0; i < runner::detail::ChildOutputGate::kMaxBufferedLines; ++i)
        {
            gate.on_line("line-" + std::to_string(i));
        }
        {
            const std::lock_guard<std::mutex> lock(sink_mutex);
            CHECK(delivered.empty());
        }

        std::atomic<bool> entered_65th{false};
        std::atomic<bool> finished_65th{false};
        std::thread reader([&] {
            entered_65th.store(true, std::memory_order_release);
            gate.on_line("line-64");
            finished_65th.store(true, std::memory_order_release);
            gate.on_line("line-65");
        });

        while (!entered_65th.load(std::memory_order_acquire))
        {
            std::this_thread::yield();
        }
        std::this_thread::sleep_for(15ms);
        CHECK(!finished_65th.load(std::memory_order_acquire));

        // Hold sink_mutex across release() + replay, mirroring RunOutput::Held -> gate.release().
        {
            const std::lock_guard<std::mutex> lock(sink_mutex);
            const std::vector<std::string> early = gate.release();
            CHECK_EQ(early.size(), runner::detail::ChildOutputGate::kMaxBufferedLines);
            for (const std::string& line : early)
            {
                delivered.push_back(line);
            }
        }
        reader.join();
        CHECK(finished_65th.load(std::memory_order_acquire));
        CHECK_EQ(delivered.size(), runner::detail::ChildOutputGate::kMaxBufferedLines + 2);
        for (std::size_t i = 0; i < delivered.size(); ++i)
        {
            check_text(delivered[i], "line-" + std::to_string(i));
        }
    }

    // 2. Full 6-worker RunParticipants + RunOutput contention test with <= 64 and > 64 lines:
    //    exercises the real `RunOutput::mutex_ -> ChildOutputGate::mutex_` (main thread) and
    //    `ChildOutputGate::mutex_` unlock -> `RunOutput::mutex_` (6 reader threads) lock order.
    ScratchDir dir;
    CheckReport check;
    check.file = "sim.yaml";
    check.config.emplace();
    constexpr std::size_t kCount = 6;
    constexpr std::size_t kBurstLines = 160;
    for (std::size_t i = 0; i < kCount; ++i)
    {
        const std::string name = "Burst" + std::to_string(i);
        check.config->participants.push_back(make_ecu(name));
        check.participants.push_back(make_checked_result(dir.path / name));
    }

    const RunPlan plan = plan_run(check, nullptr, dir.path, RunChoices{});
    RunObservers observers;
    StopRequests stops;
    RunControls controls(stops);
    RecordingRunEvents events;
    RunContext ctx{plan.config(), plan.check, plan, observers, &events, nullptr, controls, controls.time()};
    RunOutcome outcome = planned_outcome(plan);
    RunOutput output(ctx);
    RunParticipants participants(ctx, output, outcome, plan.base);

    std::vector<std::unique_ptr<MockChild>> staged(kCount);
    std::vector<std::unique_ptr<MockChild>> claimed(kCount);

    std::mutex burst_mutex;
    std::condition_variable burst_cv;
    bool child0_filled_64 = false;
    std::atomic<bool> wait_timed_out{false};

    const runner::detail::StartTaskSpawner spawn = [&](std::size_t task_idx, const runner::detail::StartTask& task) -> long {
        const std::size_t line_count = (task_idx % 2 == 0) ? kBurstLines : std::size_t{32};
        auto child = std::make_unique<MockChild>(static_cast<long>(3000 + task_idx));
        const auto gate = task.gate;
        child->reader = std::thread([&, task_idx, gate, line_count] {
            for (std::size_t line_idx = 0; line_idx < line_count; ++line_idx)
            {
                if (task_idx == 0 && line_idx == runner::detail::ChildOutputGate::kMaxBufferedLines)
                {
                    {
                        const std::lock_guard<std::mutex> lock(burst_mutex);
                        child0_filled_64 = true;
                    }
                    burst_cv.notify_all();
                }
                gate->on_line("msg-" + std::to_string(line_idx));
            }
        });
        if (task_idx == kCount - 1)
        {
            // Hold the last worker open until Burst0's reader has filled 64 lines and reached line 65.
            std::unique_lock<std::mutex> lock(burst_mutex);
            if (!burst_cv.wait_for(lock, vehicle_sil::test::scaled_timeout(10s), [&] { return child0_filled_64; }))
            {
                wait_timed_out.store(true);
            }
        }
        const long pid = child->pid;
        staged[task.participant_index] = std::move(child);
        return pid;
    };
    const auto claim = [&](std::size_t, std::size_t participant_idx) {
        claimed[participant_idx] = std::move(staged[participant_idx]);
    };

    CHECK(participants.start_children_with("silkit://127.0.0.1:8500", RunParticipants::Which::Others, spawn, claim,
                                           true, 6));
    CHECK(!wait_timed_out.load());

    for (auto& c : claimed)
    {
        CHECK(c != nullptr);
        if (c->reader.joinable())
        {
            c->reader.join();
        }
    }

    const std::vector<RecordedEvent> recorded = events.snapshot();
    verify_logs_follow_started(recorded);

    for (std::size_t i = 0; i < kCount; ++i)
    {
        const std::string name = "Burst" + std::to_string(i);
        const std::size_t expected_lines = (i % 2 == 0) ? kBurstLines : std::size_t{32};
        std::vector<std::string> got;
        for (const RecordedEvent& ev : recorded)
        {
            if (ev.kind == "log" && ev.source == name)
            {
                got.push_back(ev.detail);
            }
        }
        CHECK_EQ(got.size(), expected_lines);
        for (std::size_t line_idx = 0; line_idx < expected_lines; ++line_idx)
        {
            check_text(got[line_idx], "msg-" + std::to_string(line_idx));
        }
    }
}

TEST_CASE(runner_parallel_required_or_bridge_failure_stops_unclaimed_and_registers_started_children)
{
    // 1. Required participant fails while a later participant has already spawned in parallel and
    //    stuffed > 64 lines into its ChildOutputGate:
    //    - disabled/manual before first_fatal_index are emitted;
    //    - disabled/manual after first_fatal_index are suppressed;
    //    - unclaimed trailing tasks are skipped;
    //    - both earlier and later already-started children are claimed and their gates released.
    {
        ScratchDir dir;
        CheckReport check;
        check.file = "sim.yaml";
        check.config.emplace();

        // Indices:
        // 0: EarlyOk (task 0)
        // 1: DisabledBefore
        // 2: ManualBefore
        // 3: RequiredFail (task 1, fatal)
        // 4: DisabledAfter (must be suppressed)
        // 5: ManualAfter (must be suppressed)
        // 6: ParallelAfter (task 2, already spawned before task 1 throws; must still be claimed!)
        // 7..10: Unclaimed7..10 (tasks 3..6, must stay skipped!)
        check.config->participants.push_back(make_ecu("EarlyOk"));
        check.participants.push_back(make_checked_result(dir.path / "EarlyOk"));

        check.config->participants.push_back(make_ecu("DisabledBefore", true, false, false));
        check.participants.push_back(make_checked_result("", ParticipantStatus::Disabled));

        check.config->participants.push_back(make_ecu("ManualBefore", true, true, true));
        check.participants.push_back(make_checked_result(dir.path / "ManualBefore"));

        check.config->participants.push_back(make_ecu("RequiredFail", true, true, false));
        check.participants.push_back(make_checked_result(dir.path / "RequiredFail"));

        check.config->participants.push_back(make_ecu("DisabledAfter", true, false, false));
        check.participants.push_back(make_checked_result("", ParticipantStatus::Disabled));

        check.config->participants.push_back(make_ecu("ManualAfter", true, true, true));
        check.participants.push_back(make_checked_result(dir.path / "ManualAfter"));

        check.config->participants.push_back(make_ecu("ParallelAfter", true, true, false));
        check.participants.push_back(make_checked_result(dir.path / "ParallelAfter"));

        for (int u = 7; u <= 14; ++u)
        {
            const std::string name = "Unclaimed" + std::to_string(u);
            check.config->participants.push_back(make_ecu(name));
            check.participants.push_back(make_checked_result(dir.path / name));
        }

        const RunPlan plan = plan_run(check, nullptr, dir.path, RunChoices{});
        RunObservers observers;
        StopRequests stops;
        RunControls controls(stops);
        RecordingRunEvents events;
        RunContext ctx{plan.config(), plan.check, plan, observers, &events, nullptr, controls, controls.time()};
        RunOutcome outcome = planned_outcome(plan);
        RunOutput output(ctx);
        RunParticipants participants(ctx, output, outcome, plan.base);

        std::vector<std::unique_ptr<MockChild>> staged(plan.config().participants.size());
        std::vector<std::unique_ptr<MockChild>> claimed(plan.config().participants.size());

        std::mutex sync_mutex;
        std::condition_variable sync_cv;
        bool parallel_after_spawned = false;
        bool required_throwing = false;
        std::atomic<int> trailing_started{0};
        std::atomic<bool> sync_timed_out{false};

        const runner::detail::StartTaskSpawner spawn = [&](std::size_t task_idx, const runner::detail::StartTask& task) -> long {
            if (task_idx == 0)
            {
                auto child = std::make_unique<MockChild>(4000);
                const auto gate = task.gate;
                child->reader = std::thread([gate] { gate->on_line("early-ok-line"); });
                staged[task.participant_index] = std::move(child);
                return 4000;
            }
            if (task_idx == 1)
            {
                struct NotifyThrow
                {
                    std::mutex& m;
                    std::condition_variable& cv;
                    bool& flag;
                    ~NotifyThrow()
                    {
                        {
                            const std::lock_guard<std::mutex> g(m);
                            flag = true;
                        }
                        cv.notify_all();
                    }
                };
                {
                    std::unique_lock<std::mutex> lock(sync_mutex);
                    if (!sync_cv.wait_for(lock, vehicle_sil::test::scaled_timeout(10s),
                                          [&] { return parallel_after_spawned; }))
                    {
                        sync_timed_out.store(true);
                    }
                }
                NotifyThrow notify{sync_mutex, sync_cv, required_throwing};
                throw process::StartError("cannot start RequiredFail: No such file",
                                          process::StartError::Cause::Executable);
            }
            if (task_idx == 2)
            {
                auto child = std::make_unique<MockChild>(4006);
                const auto gate = task.gate;
                child->reader = std::thread([gate] {
                    for (std::size_t line_idx = 0; line_idx < 80; ++line_idx)
                    {
                        gate->on_line("after-" + std::to_string(line_idx));
                    }
                });
                staged[task.participant_index] = std::move(child);
                {
                    std::unique_lock<std::mutex> lock(sync_mutex);
                    parallel_after_spawned = true;
                    sync_cv.notify_all();
                    if (!sync_cv.wait_for(lock, vehicle_sil::test::scaled_timeout(10s),
                                          [&] { return required_throwing; }))
                    {
                        sync_timed_out.store(true);
                    }
                }
                std::this_thread::sleep_for(20ms);
                return 4006;
            }
            // Even under extreme preemption between throw and catch, at most one worker could claim
            // task 3 before stop_spawning is observed; sleeping here guarantees tasks 4..10 remain
            // untouched.
            trailing_started.fetch_add(1, std::memory_order_relaxed);
            std::this_thread::sleep_for(20ms);
            auto child = std::make_unique<MockChild>(static_cast<long>(4000 + task_idx));
            staged[task.participant_index] = std::move(child);
            return static_cast<long>(4000 + task_idx);
        };
        const auto claim = [&](std::size_t, std::size_t participant_idx) {
            claimed[participant_idx] = std::move(staged[participant_idx]);
        };

        CHECK(!participants.start_children_with("silkit://127.0.0.1:8500", RunParticipants::Which::Others, spawn,
                                                claim, true, 2));
        CHECK(!sync_timed_out.load());
        CHECK(trailing_started.load() <= 1);

        // Both EarlyOk (0) and ParallelAfter (6) were claimed for cleanup, while trailing
        // participants stayed skipped!
        CHECK(claimed[0] != nullptr);
        CHECK(claimed[6] != nullptr);
        for (std::size_t u = 8; u <= 14; ++u)
        {
            CHECK(claimed[u] == nullptr);
            CHECK(outcome.participants[u].start_error.empty());
        }
        check_text(outcome.participants[3].start_error, "cannot start RequiredFail: No such file");

        for (auto& c : claimed)
        {
            if (c && c->reader.joinable())
            {
                c->reader.join();
            }
        }

        const std::vector<RecordedEvent> recorded = events.snapshot();
        verify_logs_follow_started(recorded);

        bool saw_disabled_before = false;
        bool saw_manual_before = false;
        bool saw_not_started = false;
        bool saw_disabled_after = false;
        bool saw_manual_after = false;
        bool saw_parallel_after_started = false;
        std::size_t parallel_after_lines = 0;

        for (const RecordedEvent& ev : recorded)
        {
            if (ev.kind == "log" && ev.source == runner::detail::kLauncherName)
            {
                if (ev.detail == "not starting DisabledBefore: disabled")
                {
                    saw_disabled_before = true;
                }
                if (ev.detail == "not starting DisabledAfter: disabled")
                {
                    saw_disabled_after = true;
                }
            }
            else if (ev.kind == "participant:manual")
            {
                if (ev.source == "ManualBefore")
                {
                    saw_manual_before = true;
                }
                if (ev.source == "ManualAfter")
                {
                    saw_manual_after = true;
                }
            }
            else if (ev.kind == "participant:not_started" && ev.source == "RequiredFail")
            {
                saw_not_started = true;
            }
            else if (ev.kind == "participant:started" && ev.source == "ParallelAfter")
            {
                saw_parallel_after_started = true;
            }
            else if (ev.kind == "log" && ev.source == "ParallelAfter")
            {
                ++parallel_after_lines;
            }
        }

        CHECK(saw_disabled_before);
        CHECK(saw_manual_before);
        CHECK(saw_not_started);
        CHECK(!saw_disabled_after);
        CHECK(!saw_manual_after);
        CHECK(saw_parallel_after_started);
        CHECK_EQ(parallel_after_lines, std::size_t{80});
    }

    // 2. Optional participant StartError does NOT stop spawning and returns true.
    {
        ScratchDir dir;
        CheckReport check;
        check.file = "sim.yaml";
        check.config.emplace();
        check.config->participants.push_back(make_ecu("OptFail", /*required=*/false));
        check.participants.push_back(make_checked_result(dir.path / "OptFail"));
        check.config->participants.push_back(make_ecu("AfterOpt", /*required=*/true));
        check.participants.push_back(make_checked_result(dir.path / "AfterOpt"));

        const RunPlan plan = plan_run(check, nullptr, dir.path, RunChoices{});
        RunObservers observers;
        StopRequests stops;
        RunControls controls(stops);
        RecordingRunEvents events;
        RunContext ctx{plan.config(), plan.check, plan, observers, &events, nullptr, controls, controls.time()};
        RunOutcome outcome = planned_outcome(plan);
        RunOutput output(ctx);
        RunParticipants participants(ctx, output, outcome, plan.base);

        std::vector<std::unique_ptr<MockChild>> staged(2);
        std::vector<std::unique_ptr<MockChild>> claimed(2);
        const runner::detail::StartTaskSpawner spawn = [&](std::size_t task_idx, const runner::detail::StartTask& task) -> long {
            if (task_idx == 0)
            {
                throw process::StartError("optional missing", process::StartError::Cause::Executable);
            }
            staged[task.participant_index] = std::make_unique<MockChild>(5001);
            return 5001;
        };
        const auto claim = [&](std::size_t, std::size_t participant_idx) {
            claimed[participant_idx] = std::move(staged[participant_idx]);
        };

        CHECK(participants.start_children_with("silkit://127.0.0.1:8500", RunParticipants::Which::Others, spawn, claim,
                                               true, 2));
        check_text(outcome.participants[0].start_error, "optional missing");
        CHECK(claimed[1] != nullptr);
    }

    // 3. Bridge StartError (even though bridge ParticipantConfig::required is false) returns false.
    {
        ScratchDir dir;
        CheckReport check;
        check.file = "sim.yaml";
        check.config.emplace();
        for (int b = 0; b < 2; ++b)
        {
            NetworkOutside bridge_spec;
            bridge_spec.network = "CAN" + std::to_string(b);
            bridge_spec.target = "vcan" + std::to_string(b);
            bridge_spec.participant = "bridge.CAN" + std::to_string(b);
            bridge_spec.tool = "vehicle_sil_socketcan_bridge";
            bridge_spec.tool_path = dir.path / "vehicle_sil_socketcan_bridge";
            bridge_spec.arguments = std::vector<std::string>{"--interface", "vcan" + std::to_string(b)};
            check.outside.push_back(bridge_spec);
        }
        const RunPlan plan = plan_run(check, nullptr, dir.path, RunChoices{});
        RunObservers observers;
        StopRequests stops;
        RunControls controls(stops);
        RecordingRunEvents events;
        RunContext ctx{plan.config(), plan.check, plan, observers, &events, nullptr, controls, controls.time()};
        RunOutcome outcome = planned_outcome(plan);
        RunOutput output(ctx);
        RunParticipants participants(ctx, output, outcome, plan.base);

        std::vector<std::unique_ptr<MockChild>> staged(plan.config().participants.size());
        std::vector<std::unique_ptr<MockChild>> claimed(plan.config().participants.size());
        const runner::detail::StartTaskSpawner spawn = [&](std::size_t task_idx, const runner::detail::StartTask& task) -> long {
            if (task_idx == 0)
            {
                throw process::StartError("bridge start failed", process::StartError::Cause::System);
            }
            staged[task.participant_index] = std::make_unique<MockChild>(6001);
            return 6001;
        };
        const auto claim = [&](std::size_t, std::size_t participant_idx) {
            claimed[participant_idx] = std::move(staged[participant_idx]);
        };

        CHECK(!participants.start_children_with("silkit://127.0.0.1:8500", RunParticipants::Which::Bridges, spawn,
                                                claim, false, 1));
        check_text(outcome.participants[0].start_error, "bridge start failed");
        CHECK(claimed[1] == nullptr);
    }
}

TEST_CASE(runner_parallel_unexpected_exception_joins_workers_and_abandons_blocked_readers)
{
    ScratchDir dir;
    CheckReport check;
    check.file = "sim.yaml";
    check.config.emplace();
    constexpr std::size_t kCount = 6;
    for (std::size_t i = 0; i < kCount; ++i)
    {
        const std::string name = "ExEcu" + std::to_string(i);
        check.config->participants.push_back(make_ecu(name));
        check.participants.push_back(make_checked_result(dir.path / name));
    }

    const RunPlan plan = plan_run(check, nullptr, dir.path, RunChoices{});
    RunObservers observers;
    StopRequests stops;
    RunControls controls(stops);
    RecordingRunEvents events;
    RunContext ctx{plan.config(), plan.check, plan, observers, &events, nullptr, controls, controls.time()};
    RunOutcome outcome = planned_outcome(plan);
    RunOutput output(ctx);
    RunParticipants participants(ctx, output, outcome, plan.base);

    std::atomic<int> active_workers{0};
    std::mutex gate_mutex;
    std::condition_variable gate_cv;
    bool reader_stuffed_over_64 = false;
    bool threw = false;
    std::atomic<bool> timed_out{false};

    bool caught = false;
    {
        // Declared outside start_children_with(), exactly as RunParticipants::start_children() does:
        // if AbandonOnException / AbandonUnclaimedGates failed to call gate->abandon() before
        // rethrowing, ~MockChild() joining `reader` here would deadlock on line 65!
        std::vector<std::unique_ptr<MockChild>> staged(kCount);
        const runner::detail::StartTaskSpawner spawn = [&](std::size_t task_idx, const runner::detail::StartTask& task) -> long {
            active_workers.fetch_add(1, std::memory_order_acq_rel);
            struct ActiveGuard
            {
                std::atomic<int>& count;
                ~ActiveGuard() { count.fetch_sub(1, std::memory_order_acq_rel); }
            } active_guard{active_workers};

            if (task_idx == 0)
            {
                auto child = std::make_unique<MockChild>(7000);
                const auto gate = task.gate;
                child->reader = std::thread([&, gate] {
                    for (std::size_t line_idx = 0; line_idx < 100; ++line_idx)
                    {
                        if (line_idx == runner::detail::ChildOutputGate::kMaxBufferedLines)
                        {
                            {
                                const std::lock_guard<std::mutex> lock(gate_mutex);
                                reader_stuffed_over_64 = true;
                            }
                            gate_cv.notify_all();
                        }
                        gate->on_line("unclaimed-" + std::to_string(line_idx));
                    }
                });
                staged[task.participant_index] = std::move(child);
                std::unique_lock<std::mutex> lock(gate_mutex);
                if (!gate_cv.wait_for(lock, vehicle_sil::test::scaled_timeout(10s), [&] { return threw; }))
                {
                    timed_out.store(true);
                }
                return 7000;
            }
            if (task_idx == 1)
            {
                std::unique_lock<std::mutex> lock(gate_mutex);
                if (!gate_cv.wait_for(lock, vehicle_sil::test::scaled_timeout(10s),
                                      [&] { return reader_stuffed_over_64; }))
                {
                    timed_out.store(true);
                }
                threw = true;
                lock.unlock();
                gate_cv.notify_all();
                throw std::runtime_error("unexpected spawn callback error");
            }
            std::unique_lock<std::mutex> lock(gate_mutex);
            if (!gate_cv.wait_for(lock, vehicle_sil::test::scaled_timeout(10s), [&] { return threw; }))
            {
                timed_out.store(true);
            }
            return static_cast<long>(7000 + task_idx);
        };
        const auto claim = [](std::size_t, std::size_t) {};

        try
        {
            static_cast<void>(participants.start_children_with("silkit://127.0.0.1:8500",
                                                               RunParticipants::Which::Others, spawn, claim, true, 4));
        }
        catch (const std::runtime_error& e)
        {
            caught = std::string(e.what()) == "unexpected spawn callback error";
        }
        CHECK_EQ(active_workers.load(), 0);
    }

    CHECK(caught);
    CHECK(!timed_out.load());
    // No participant log may escape when `participant_started` was never emitted.
    for (const RecordedEvent& ev : events.snapshot())
    {
        CHECK(ev.kind != "log" || ev.source == runner::detail::kLauncherName);
    }
}

TEST_CASE(runner_parallel_real_posix_start_children_keeps_children_alive_on_main_thread)
{
    ScratchDir dir;
    CheckReport check;
    check.file = "sim.yaml";
    check.config.emplace();
    for (int i = 0; i < 3; ++i)
    {
        ParticipantConfig p;
        p.name = "Helper" + std::to_string(i);
        p.describe = false;
        p.command = {VEHICLE_SIL_PROCESS_HELPER, "--out", "hello-" + std::to_string(i) + "\n", "--sleep-ms", "60000",
                     "--uri", "{registry_uri}"};
        check.config->participants.push_back(p);
        check.participants.push_back(make_checked_result(VEHICLE_SIL_PROCESS_HELPER));
    }

    const RunPlan plan = plan_run(check, nullptr, dir.path, RunChoices{});
    RunObservers observers;
    StopRequests stops;
    RunControls controls(stops);
    RecordingRunEvents events;
    RunContext ctx{plan.config(), plan.check, plan, observers, &events, nullptr, controls, controls.time()};
    RunOutcome outcome = planned_outcome(plan);
    RunOutput output(ctx);
    RunParticipants participants(ctx, output, outcome, plan.base);

    CHECK(participants.start_children("silkit://127.0.0.1:8500", RunParticipants::Which::Others));
    // Give the kernel time to deliver any erroneous PR_SET_PDEATHSIG if a temporary thread had
    // spawned the children; all 3 processes must still be alive.
    std::this_thread::sleep_for(50ms);
    CHECK_EQ(participants.look_at_children(true), -1);

    std::exception_ptr cleanup_error;
    participants.end_children(false, 0, cleanup_error);
    CHECK(!cleanup_error);

    const std::vector<RecordedEvent> recorded = events.snapshot();
    verify_logs_follow_started(recorded);
    for (int i = 0; i < 3; ++i)
    {
        const std::string name = "Helper" + std::to_string(i);
        const std::string expected_line = "hello-" + std::to_string(i);
        const bool found = std::any_of(recorded.begin(), recorded.end(), [&](const RecordedEvent& ev) {
            return ev.kind == "log" && ev.source == name && ev.detail == expected_line;
        });
        CHECK(found);
    }
}

TEST_CASE(peer_reference_start_children_working_directories_and_manual_guidance)
{
    ScratchDir dir;
    const fs::path vehicleDir = dir.path / "vehicle";
    const fs::path dirA = dir.path / "peers" / "a";
    const fs::path dirB = dir.path / "peers" / "b";
    const fs::path bridgeDir = dir.path / "tools";
    fs::create_directories(vehicleDir);
    fs::create_directories(dirA);
    fs::create_directories(dirB);
    fs::create_directories(bridgeDir);

    CheckReport check;
    check.file = "sim.yaml";
    check.config.emplace();

    // 0: Direct managed ECU (base_dir empty -> vehicleDir).
    check.config->participants.push_back(make_ecu("DirectEcu"));
    check.participants.push_back(make_checked_result(vehicleDir / "ecu"));

    // 1: Peer A managed ECU (base_dir == dirA / "." -> dirA without dots).
    ParticipantConfig peerA = make_ecu("PeerA");
    peerA.peer = "../peers/a/peer.yaml";
    peerA.base_dir = dirA / ".";
    peerA.command = {"./ecu", "./rel.cfg", "--uri", "{registry_uri}"};
    check.config->participants.push_back(peerA);
    check.participants.push_back(make_checked_result(dirA / "ecu"));

    // 2: Peer B managed ECU (base_dir == dirB -> dirB).
    ParticipantConfig peerB = make_ecu("PeerB");
    peerB.peer = "../peers/b/peer.yaml";
    peerB.base_dir = dirB;
    peerB.command = {"./ecu", "./rel.cfg", "--uri", "{registry_uri}"};
    check.config->participants.push_back(peerB);
    check.participants.push_back(make_checked_result(dirB / "ecu"));

    // 3: Direct manual ECU (base_dir empty -> vehicleDir).
    check.config->participants.push_back(make_ecu("ManualDirect", true, true, true));
    check.participants.push_back(make_checked_result(vehicleDir / "manual_direct"));

    // 4: Peer A manual ECU (base_dir == dirA -> dirA).
    ParticipantConfig manualPeer = make_ecu("ManualPeer", true, true, true);
    manualPeer.peer = "../peers/a/peer_manual.yaml";
    manualPeer.base_dir = dirA;
    manualPeer.command = {"./ecu", "./rel.cfg", "--uri", "{registry_uri}"};
    check.config->participants.push_back(manualPeer);
    check.participants.push_back(make_checked_result(dirA / "ecu"));

    // 5: --connect bridge (working_directory must stay bridge_working_directory(tool_path)).
    NetworkOutside bridgeSpec;
    bridgeSpec.network = "CAN1";
    bridgeSpec.target = "vcan0";
    bridgeSpec.participant = "bridge.CAN1";
    bridgeSpec.tool = "vehicle_sil_socketcan_bridge";
    bridgeSpec.tool_path = bridgeDir / "vehicle_sil_socketcan_bridge";
    bridgeSpec.arguments = std::vector<std::string>{"--interface", "vcan0"};
    check.outside.push_back(bridgeSpec);

    const RunPlan plan = plan_run(check, nullptr, vehicleDir, RunChoices{});
    // RunPlan::base must stay the vehicle directory for the whole run.
    CHECK(fs::equivalent(plan.base, vehicleDir));

    RunObservers observers;
    StopRequests stops;
    RunControls controls(stops);
    RecordingRunEvents events;
    RunContext ctx{plan.config(), plan.check, plan, observers, &events, nullptr, controls, controls.time()};
    RunOutcome outcome = planned_outcome(plan);
    RunOutput output(ctx);
    RunParticipants participants(ctx, output, outcome, plan.base);

    std::vector<fs::path> observed_workdirs(plan.config().participants.size());
    std::vector<std::vector<std::string>> observed_args(plan.config().participants.size());
    const runner::detail::StartTaskSpawner spawn = [&](std::size_t, const runner::detail::StartTask& task) -> long {
        observed_workdirs[task.participant_index] = task.working_directory;
        observed_args[task.participant_index] = task.arguments;
        return static_cast<long>(8000 + task.participant_index);
    };
    const auto claim = [](std::size_t, std::size_t) {};

    CHECK(participants.start_children_with("silkit://127.0.0.1:8500", RunParticipants::Which::Bridges, spawn, claim,
                                           false, 1));
    CHECK(participants.start_children_with("silkit://127.0.0.1:8500", RunParticipants::Which::Others, spawn, claim,
                                           false, 1));

    // Direct participant uses vehicleDir; PeerA uses dirA; PeerB uses dirB; bridge uses bridgeDir.
    CHECK(fs::equivalent(observed_workdirs[0], vehicleDir));
    CHECK(fs::equivalent(observed_workdirs[1], dirA));
    CHECK(fs::equivalent(observed_workdirs[2], dirB));
    CHECK(fs::equivalent(observed_workdirs[5], bridgeDir));
    // Relative arguments in command[1..] are passed verbatim without path rewriting.
    CHECK(!observed_args[1].empty());
    check_text(observed_args[1][0], "./rel.cfg");
    CHECK(!observed_args[2].empty());
    check_text(observed_args[2][0], "./rel.cfg");
    // RunPlan::base remains the vehicle directory.
    CHECK(fs::equivalent(plan.base, vehicleDir));

    // Manual participants: event working_directory and launcher text match per-participant base.
    const std::vector<RecordingRunEvents::ManualEvent> manuals = events.manual_snapshot();
    CHECK_EQ(manuals.size(), std::size_t{2});
    check_text(manuals[0].name, "ManualDirect");
    CHECK(fs::equivalent(process::path_from_utf8(manuals[0].working_directory), vehicleDir));
    check_text(manuals[1].name, "ManualPeer");
    CHECK(fs::equivalent(process::path_from_utf8(manuals[1].working_directory), dirA));
    CHECK(manuals[1].command.size() >= 2);
    check_text(manuals[1].command[1], "./rel.cfg");

    fs::path nativeVehicleDir = fs::absolute(vehicleDir);
    nativeVehicleDir.make_preferred();
    fs::path nativeDirA = fs::absolute(dirA);
    nativeDirA.make_preferred();
    bool saw_direct_manual_dir = false;
    bool saw_peer_manual_dir = false;
    for (const RecordedEvent& ev : events.snapshot())
    {
        if (ev.kind == "log" && ev.source == runner::detail::kLauncherName)
        {
            if (ev.detail.find("not starting ManualDirect:") == 0 &&
                ev.detail.find("In the directory " + process::utf8_from_path(nativeVehicleDir) + ", run:") !=
                    std::string::npos)
            {
                saw_direct_manual_dir = true;
            }
            if (ev.detail.find("not starting ManualPeer:") == 0 &&
                ev.detail.find("In the directory " + process::utf8_from_path(nativeDirA) + ", run:") !=
                    std::string::npos)
            {
                saw_peer_manual_dir = true;
            }
        }
    }
    CHECK(saw_direct_manual_dir);
    CHECK(saw_peer_manual_dir);
}

TEST_CASE(start_children_with_external_can_populates_slot_preserving_generated_bridge_occupants_and_flags)
{
    ScratchDir dir;
    const fs::path vehicleDir = dir.path / "vehicle";
    const fs::path bridgeDir = dir.path / "bridges";
    fs::create_directories(vehicleDir);
    fs::create_directories(bridgeDir);

    CheckReport check;
    check.file = "sim.yaml";
    check.config.emplace();

    for (const char* bus : {"CAN1", "CAN2"})
    {
        NetworkConfig net;
        net.name = bus;
        net.kind = NetworkKind::Can;
        net.valid = true;
        check.config->networks.push_back(std::move(net));
    }

    // Slot 0: enabled required virtual-time ECU supporting autonomous-batch-start.
    {
        ParticipantConfig ecu_a = make_ecu("EcuA", true, true, false);
        ecu_a.describe = true;
        ecu_a.command = {"./ecu_a"};
        check.config->participants.push_back(std::move(ecu_a));

        ParticipantResult res_a = make_checked_result(vehicleDir / "ecu_a", ParticipantStatus::Described);
        res_a.ecu.emplace();
        res_a.ecu->description.name = "EcuA";
        res_a.ecu->description.step = 10ms;
        res_a.ecu->description.features = {std::string(ecu_executable::kFeatureAutonomousBatchStart)};
        check.participants.push_back(std::move(res_a));
    }

    // Slot 1: disabled standby ECU (must remain an empty slot in ActiveOccupantsTable).
    {
        ParticipantConfig standby = make_ecu("StandbyB", true, false, false);
        standby.describe = true;
        standby.command = {"./ecu_b"};
        check.config->participants.push_back(std::move(standby));
        check.participants.push_back(make_checked_result("", ParticipantStatus::Disabled));
    }

    // Slots 2 and 3: RunPlan-generated external CAN bridges.
    NetworkOutside b1;
    b1.network = "CAN1";
    b1.tool = "vehicle_sil_socketcan_bridge";
    b1.tool_path = bridgeDir / "vehicle_sil_socketcan_bridge";
    b1.target = "vcan0";
    b1.participant = "bridge.CAN1";
    b1.arguments = std::vector<std::string>{"--network", "CAN1", "--interface", "vcan0", "--bitrate", "500000"};

    NetworkOutside b2;
    b2.network = "CAN2";
    b2.tool = "vehicle_sil_vector_xl_bridge";
    b2.tool_path = bridgeDir / "vehicle_sil_vector_xl_bridge";
    b2.target = "xl:virtual:2";
    b2.participant = "bridge.CAN2";
    b2.arguments = std::vector<std::string>{"--network", "CAN2", "--xl-target", "virtual", "--xl-channel", "2"};
    b2.resolved_device = "xl-virtual-59-1";

    check.outside = {b1, b2};
    check.time_lock = TimeLock{true, {"CAN1", "CAN2"}, {}};

    const RunPlan plan = plan_run(check, nullptr, vehicleDir, RunChoices{});
    CHECK(plan.autonomous_batch_start);
    CHECK_EQ(plan.run_fixed_config().participants.size(), std::size_t{2});
    CHECK_EQ(plan.config().participants.size(), std::size_t{4});

    RunObservers observers;
    StopRequests stops;
    RunControls controls(stops);
    RecordingRunEvents events;
    RunContext ctx{plan.config(), plan.check, plan, observers, &events, nullptr, controls, controls.time()};
    RunOutcome outcome = planned_outcome(plan);
    RunOutput output(ctx);
    RunParticipants participants(ctx, output, outcome, plan.base);
    const std::shared_ptr<runner::detail::ActiveOccupantsTable> occupants = participants.enable_active_occupants();
    CHECK(occupants != nullptr);

    std::vector<std::optional<runner::detail::StartTask>> captured(plan.config().participants.size());
    const runner::detail::StartTaskSpawner spawn = [&](std::size_t, const runner::detail::StartTask& task) -> long {
        captured[task.participant_index] = task;
        return static_cast<long>(9000 + task.participant_index);
    };
    const auto claim = [](std::size_t, std::size_t) {};

    CHECK(participants.start_children_with("silkit://127.0.0.1:8500", RunParticipants::Which::Bridges, spawn, claim,
                                           false, 1));
    CHECK(participants.start_children_with("silkit://127.0.0.1:8500", RunParticipants::Which::Others, spawn, claim,
                                           false, 1));

    // Verify autonomous flags & cooperative stdin stop apply ONLY to EcuA (slot 0), never to bridges (slots 2, 3).
    const auto has_arg = [](const std::vector<std::string>& args, std::string_view flag) {
        return std::find(args.begin(), args.end(), flag) != args.end();
    };
    const auto env_value = [](const std::vector<std::pair<std::string, std::string>>& env,
                              std::string_view key) -> std::string {
        for (const auto& [k, v] : env)
        {
            if (k == key)
            {
                return v;
            }
        }
        return {};
    };

    CHECK(captured[0].has_value());
    CHECK(!captured[1].has_value());
    CHECK(captured[2].has_value());
    CHECK(captured[3].has_value());

    CHECK(captured[0]->cooperative_stop_stdin);
    CHECK(has_arg(captured[0]->arguments, ecu_executable::kAutonomousBatchStartArgument));
    check_text(env_value(captured[0]->environment, "VEHICLE_SIL_COOPERATIVE_STOP_STDIN"), "1");

    for (const std::size_t bslot : {std::size_t{2}, std::size_t{3}})
    {
        CHECK(!captured[bslot]->cooperative_stop_stdin);
        CHECK(!has_arg(captured[bslot]->arguments, ecu_executable::kAutonomousBatchStartArgument));
        CHECK(!has_arg(captured[bslot]->arguments, ecu_executable::kAutonomousLateJoinArgument));
        CHECK(!has_arg(captured[bslot]->arguments, ecu_executable::kSampleEveryStepArgument));
        check_text(env_value(captured[bslot]->environment, "VEHICLE_SIL_COOPERATIVE_STOP_STDIN"), "0");
    }

    // Verify ActiveOccupantsTable preserves empty slot 1 and records authoritative ActiveGeneratedBridge at slots 2, 3.
    const auto slots = occupants->snapshot_slots();
    CHECK_EQ(slots.size(), std::size_t{4});
    CHECK(slots[0].has_value());
    CHECK(!slots[1].has_value());
    CHECK(slots[2].has_value());
    CHECK(slots[3].has_value());

    CHECK(slots[0]->slot == std::optional<std::size_t>{0});
    check_text(slots[0]->effective_participant.name, "EcuA");
    CHECK(!slots[0]->generated_bridge.has_value());

    CHECK(slots[2]->slot == std::optional<std::size_t>{2});
    CHECK(slots[2]->generated_bridge.has_value());
    CHECK_EQ(slots[2]->generated_bridge->slot, std::size_t{2});
    check_text(slots[2]->generated_bridge->network, "CAN1");
    check_text(slots[2]->generated_bridge->participant, "bridge.CAN1");
    check_text(slots[2]->generated_bridge->tool, "vehicle_sil_socketcan_bridge");
    CHECK(slots[2]->generated_bridge->executable == b1.tool_path);
    check_text(slots[2]->generated_bridge->target, "vcan0");
    CHECK(slots[2]->generated_bridge->arguments == *b1.arguments);
    CHECK(slots[2]->generated_bridge->resolved_device.empty());

    CHECK(slots[3]->slot == std::optional<std::size_t>{3});
    CHECK(slots[3]->generated_bridge.has_value());
    CHECK_EQ(slots[3]->generated_bridge->slot, std::size_t{3});
    check_text(slots[3]->generated_bridge->network, "CAN2");
    check_text(slots[3]->generated_bridge->participant, "bridge.CAN2");
    check_text(slots[3]->generated_bridge->tool, "vehicle_sil_vector_xl_bridge");
    CHECK(slots[3]->generated_bridge->executable == b2.tool_path);
    check_text(slots[3]->generated_bridge->target, "xl:virtual:2");
    CHECK(slots[3]->generated_bridge->arguments == *b2.arguments);
    check_text(slots[3]->generated_bridge->resolved_device, "xl-virtual-59-1");
}
