// SPDX-License-Identifier: MIT
//
// End-to-end integration tests for detailed CAN simulation hosted in-process inside Runner:
// initial and late-join individual Stop + same-name restart, CAN arbitration and transmission
// timing (CanBusModel::frame_duration), per-ECU sequence and virtual-time continuity, optional
// and required sudden death (SIGKILL / TerminateProcess), selective-fault / external exclusion
// guards, and RunConnection / RunCanSimulator teardown lifetime under close-deadline overrun.
//
// usage: vehicle_sil_launch_detailed_can_test <test ECU executable> <scratch directory> <process helper> <part>
#include "failure_trace.hpp"
#include "launch_late_join_support.hpp"
#include "run_can_simulator.hpp"
#include "run_connection.hpp"

#include "vehicle_sil/can/bus_model.hpp"
#include "vehicle_sil/can_netsim/can_bus_simulator.hpp"
#include "vehicle_sil/core/participant_runtime.hpp"
#include "vehicle_sil/runner/detail/runner.hpp"
#include "vehicle_sil/runner/run_plan.hpp"

#include <silkit/config/IParticipantConfiguration.hpp>
#include <silkit/vendor/CreateSilKitRegistry.hpp>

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
#endif

#include <algorithm>
#include <array>
#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstdio>
#include <exception>
#include <filesystem>
#include <fstream>
#include <functional>
#include <future>
#include <initializer_list>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <sstream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

namespace {

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::launch_late_join_test;

inline constexpr std::int64_t kSimStepMs = 10;
inline constexpr std::int64_t kSimStepNs = kSimStepMs * 1'000'000LL;
inline constexpr std::uint32_t kBitrate = 500'000u;
inline constexpr std::uint32_t kIdA = 0x100u;
inline constexpr std::uint32_t kIdD = 0x180u;
inline constexpr std::uint32_t kIdB = 0x200u;

std::int64_t classic_std_8byte_duration_ns(std::uint32_t bitrate)
{
    const std::array<std::uint8_t, 8> payload{};
    return std::chrono::duration_cast<std::chrono::nanoseconds>(
               can::frame_duration(can::Frame::standard(kIdA, payload), bitrate))
        .count();
}

struct HearEntry
{
    std::int64_t ts_ns = 0;
    std::uint32_t id = 0;
    bool extended = false;
    std::uint8_t len = 0;
    std::uint64_t seq = 0;

    [[nodiscard]] std::int64_t slot() const noexcept { return ts_ns / kSimStepNs; }
    [[nodiscard]] std::int64_t offset_ns() const noexcept { return ts_ns % kSimStepNs; }
};

std::vector<HearEntry> read_hear_log(const fs::path& path)
{
    const std::string text = read_file_text(path);
    std::vector<HearEntry> out;
    if (text.empty())
    {
        return out;
    }
    std::istringstream in(text);
    for (std::string line; std::getline(in, line);)
    {
        if (!line.empty() && line.back() == '\r')
        {
            line.pop_back();
        }
        if (line.empty())
        {
            continue;
        }
        // Format: <timestamp_ns>,0x<hex_id>,<std|ext>,<len>,<seq>
        std::vector<std::string> cols;
        std::istringstream ls(line);
        for (std::string col; std::getline(ls, col, ',');)
        {
            cols.push_back(std::move(col));
        }
        if (cols.size() != 5)
        {
            throw std::runtime_error("malformed hear-log line: " + line);
        }
        HearEntry e;
        e.ts_ns = std::stoll(cols[0]);
        e.id = static_cast<std::uint32_t>(std::stoul(cols[1], nullptr, 16));
        e.extended = cols[2] == "ext";
        require(cols[2] == "std" || cols[2] == "ext", "unexpected format in hear-log: " + line);
        e.len = static_cast<std::uint8_t>(std::stoul(cols[3]));
        e.seq = std::stoull(cols[4]);
        out.push_back(e);
    }
    return out;
}

using SlotMap = std::map<std::int64_t, std::vector<HearEntry>>;

SlotMap group_by_slot(const std::vector<HearEntry>& entries)
{
    SlotMap by_slot;
    for (const HearEntry& e : entries)
    {
        by_slot[e.slot()].push_back(e);
    }
    return by_slot;
}

bool slot_has_exact_ids(const std::vector<HearEntry>& frames, std::initializer_list<std::uint32_t> expected)
{
    if (frames.size() != expected.size())
    {
        return false;
    }
    std::size_t i = 0;
    for (const std::uint32_t id : expected)
    {
        if (frames[i].id != id)
        {
            return false;
        }
        ++i;
    }
    return true;
}

std::size_t count_slots_matching(const SlotMap& by_slot, std::int64_t after_slot,
                                 std::initializer_list<std::uint32_t> expected)
{
    std::size_t count = 0;
    for (const auto& [slot, frames] : by_slot)
    {
        if (slot > after_slot && slot_has_exact_ids(frames, expected))
        {
            ++count;
        }
    }
    return count;
}

std::int64_t max_slot_of(const SlotMap& by_slot)
{
    return by_slot.empty() ? -1 : by_slot.rbegin()->first;
}

/// Checks universal detailed-CAN invariants on every slot observed by C:
/// - All frames are classic standard 8-byte frames from {kIdA, kIdD, kIdB}.
/// - No duplicate ID within the same slot.
/// - Frames within each slot arrive in strict arbitration order (kIdA < kIdD < kIdB).
/// - Each frame completes at exact slot boundary + (rank + 1) * frame_dur_ns.
void verify_slot_arbitration_and_timing(const std::vector<HearEntry>& entries, std::int64_t frame_dur_ns,
                                        const std::string& label)
{
    require(!entries.empty(), label + ": hear-log is empty");
    const SlotMap by_slot = group_by_slot(entries);
    for (const auto& [slot, frames] : by_slot)
    {
        for (std::size_t i = 0; i < frames.size(); ++i)
        {
            const HearEntry& f = frames[i];
            require(!f.extended && f.len == 8,
                    label + ": unexpected frame format/len at slot " + std::to_string(slot));
            require(f.id == kIdA || f.id == kIdD || f.id == kIdB,
                    label + ": unexpected CAN id at slot " + std::to_string(slot));
            if (i > 0)
            {
                const can::Frame prev_f = can::Frame::standard(frames[i - 1].id);
                const can::Frame cur_f = can::Frame::standard(f.id);
                require(frames[i - 1].id != f.id,
                        label + ": duplicate CAN id " + std::to_string(f.id) + " in slot " + std::to_string(slot));
                require(can::goes_first(prev_f, cur_f),
                        label + ": arbitration violation in slot " + std::to_string(slot) + ": id " +
                            std::to_string(frames[i - 1].id) + " preceded id " + std::to_string(f.id));
            }
            const std::int64_t expected_offset = static_cast<std::int64_t>(i + 1) * frame_dur_ns;
            if (f.offset_ns() != expected_offset)
            {
                std::ostringstream oss;
                oss << label << ": slot " << slot << " rank " << i << " id=0x" << std::hex << f.id << std::dec
                    << " expected offset " << expected_offset << " ns, got " << f.offset_ns() << " ns";
                throw std::runtime_error(oss.str());
            }
        }
    }
}

/// Checks that a continuously running ECU has unbroken consecutive slots and monotonic 1-based seq.
void verify_continuous_sequence(const SlotMap& by_slot, std::uint32_t id, const std::string& label)
{
    std::optional<std::int64_t> prev_slot;
    std::uint64_t expected_seq = 1;
    std::size_t seen = 0;
    for (const auto& [slot, frames] : by_slot)
    {
        for (const HearEntry& f : frames)
        {
            if (f.id != id)
            {
                continue;
            }
            if (prev_slot.has_value())
            {
                require(slot == *prev_slot + 1,
                        label + ": slot gap for id " + std::to_string(id) + " from " + std::to_string(*prev_slot) +
                            " to " + std::to_string(slot));
            }
            require(f.seq == expected_seq,
                    label + ": sequence mismatch for id " + std::to_string(id) + " at slot " +
                        std::to_string(slot) + ": expected " + std::to_string(expected_seq) + ", got " +
                        std::to_string(f.seq));
            prev_slot = slot;
            ++expected_seq;
            ++seen;
        }
    }
    require(seen > 0, label + ": saw 0 frames for continuous id " + std::to_string(id));
}

/// Checks a stopped+restarted ECU splits into at least `min_generations` contiguous runs,
/// each starting at seq == 1 and incrementing by +1 without gaps or duplicates.
std::size_t verify_restarted_generations(const SlotMap& by_slot, std::uint32_t id, std::size_t min_generations,
                                         const std::string& label)
{
    std::size_t generations = 0;
    std::optional<std::int64_t> prev_slot;
    std::uint64_t expected_seq = 0;
    for (const auto& [slot, frames] : by_slot)
    {
        for (const HearEntry& f : frames)
        {
            if (f.id != id)
            {
                continue;
            }
            if (!prev_slot.has_value() || slot > *prev_slot + 1)
            {
                ++generations;
                expected_seq = 1;
            }
            require(f.seq == expected_seq,
                    label + ": generation " + std::to_string(generations) + " seq mismatch for id " +
                        std::to_string(id) + " at slot " + std::to_string(slot) + ": expected " +
                        std::to_string(expected_seq) + ", got " + std::to_string(f.seq));
            prev_slot = slot;
            ++expected_seq;
        }
    }
    require(generations >= min_generations,
            label + ": expected >= " + std::to_string(min_generations) + " generations for id " +
                std::to_string(id) + ", got " + std::to_string(generations));
    return generations;
}

void verify_step_continuity(const control::Hub& hub, const std::string& peer, const std::string& label)
{
    const control::PeerInfo info = connected_peer_of(hub, peer);
    const auto snap = hub.latest(peer);
    require(snap != nullptr, label + ": missing snapshot for " + peer);
    const auto first = int_from_snapshot(info, *snap, "first_step_ms");
    const auto last = int_from_snapshot(info, *snap, "last_step_ms");
    const auto count = int_from_snapshot(info, *snap, "step_count");
    require(first && *first == 0 && count && *count > 1 && last && (*last - *first) == (*count - 1) * kSimStepMs,
            label + ": step continuity broken for " + peer);
}

// Started confirms the connection, but the Hub latches first_step only on sample 1.
void verify_late_join_step(const control::Hub& hub, std::string_view name, const runner::PeerStartOutcome& started,
                           long pid, const std::string& label)
{
    const std::string target = label + " (pid " + std::to_string(pid) + ", connection " +
                               std::to_string(started.connection_id) + ", incarnation " + started.incarnation + ")";
    require(started.connection_id != 0 && !started.incarnation.empty(), target + ": missing start identity");
    eventually(
        [&] {
            const auto peer = find_peer_info(hub, name);
            require(peer && peer->connected, target + ": disconnected before the first sample");
            require(peer->connection_id == started.connection_id && peer->incarnation == started.incarnation,
                    target + ": connection or incarnation changed before the first sample");
            require(process_alive(pid), target + ": process exited before the first sample");
            if (!peer->first_step)
            {
                return false;
            }
            require(*peer->first_step > SimTime{}, target + ": expected a non-zero first step, got " +
                                                       std::to_string(to_ns(*peer->first_step)) + " ns");
            return true;
        },
        "first sample of " + target);
}

void wait_for_intake_ready(runner::RunControls& controls, const std::string& label)
{
    eventually(
        [&] {
            bool ready = false;
            controls.time().look([&](const runner::TimeFacts& facts) {
                ready = controls.phase() == runner::Phase::Running &&
                        facts.situation.stage == runner::ControlStage::Attached;
            });
            return ready;
        },
        label + ": Runner peer-op intake ready");
}

void force_kill_os_process(long pid)
{
    require(pid > 0, "force_kill_os_process: invalid pid");
#ifdef _WIN32
    HANDLE h = ::OpenProcess(PROCESS_TERMINATE, FALSE, static_cast<DWORD>(pid));
    require(h != nullptr, "OpenProcess(PROCESS_TERMINATE) failed for pid " + std::to_string(pid));
    const BOOL ok = ::TerminateProcess(h, 137);
    ::CloseHandle(h);
    require(ok != 0, "TerminateProcess failed for pid " + std::to_string(pid));
#else
    require(::kill(static_cast<pid_t>(pid), SIGKILL) == 0,
            "SIGKILL failed for pid " + std::to_string(pid));
#endif
}

launch::RunRequest detailed_can_request(const fs::path& dir)
{
    launch::RunRequest req = sim_of(dir);
    req.intent.detailed_can = true;
    return req;
}

void require_planned_autonomous_detailed_can(const launch::RunRequest& req, const fs::path& sub,
                                             const std::string& label)
{
    const launch::Checked checked = launch::check_file(req);
    require(checked.passed() && checked.config.has_value(),
            label + ": check_file failed: " + launch::format_text(checked));
    const runner::RunChoices choices = launch::run_choices(req);
    const runner::RunPlan plan = runner::plan_run(checked, nullptr, sub, choices, {}, /*control_server=*/false);
    require(plan.detailed_can, label + ": expected plan.detailed_can == true");
    require(plan.autonomous_batch_start, label + ": expected plan.autonomous_batch_start == true");
}

// ============================================================================
// Part 1: Real-Runner detailed CAN lifecycle: initial & late-join individual
// Stop, same-name restart, CAN arbitration & exact transmission time, per-ECU
// sequence continuity, surviving virtual-time continuity, and whole-run Stop.
// ============================================================================
void detailed_can_lifecycle_arbitration_and_timing(const fs::path& ecu, const fs::path&, const fs::path& dir)
{
    require(can::silkit_supports_netsim_departure(), "build must have patched SIL Kit NetSim departure support");
    const std::int64_t frame_dur_ns = classic_std_8byte_duration_ns(kBitrate);
    require(frame_dur_ns == 222'000LL, "expected classic 8-byte std frame duration at 500 kbps == 222000 ns");

    const TempDir sub_dir(dir, "dcan_lifecycle");
    const fs::path& sub = sub_dir.path;
    const fs::path hear_log = sub / "C_heard.csv";
    std::error_code ec;

    write_file_atomic(sub / "A.behaviour",
                      "pid\ncan-bitrate CAN0 500000\ntalk-id CAN0 0x100 std 8\nstep-variables\n");
    write_file_atomic(sub / "B.behaviour",
                      "pid\ncan-bitrate CAN0 500000\ntalk-id CAN0 0x200 std 8\nstep-variables\n");
    write_file_atomic(sub / "C.behaviour",
                      "pid\ncan-bitrate CAN0 500000\nhear-log CAN0 C_heard.csv\nstep-variables\n");
    write_file_atomic(sub / "D.behaviour",
                      "pid\ncan-bitrate CAN0 500000\ntalk-id CAN0 0x180 std 8\nstep-variables\n");

    write_sim_yaml(sub, ecu,
                   {{"A", true, true}, {"B", true, true}, {"C", true, true}, {"D", false}},
                   {"CAN0"}, static_cast<int>(kSimStepMs));

    const launch::RunRequest req = detailed_can_request(sub);
    require_planned_autonomous_detailed_can(req, sub, "Part 1 detailed CAN lifecycle");

    const CheckedOccupants checked = check_sim_occupants(sub);
    const config::SimulationConfig& fixed_cfg = checked.config;
    auto results_map = checked.results;

    long a_pid_1 = 0;
    long a_pid_2 = 0;
    long b_pid = 0;
    long c_pid = 0;
    long d_pid_1 = 0;
    long d_pid_2 = 0;
    std::int64_t slot_before_a_stop = -1;
    std::int64_t slot_before_a_restart = -1;
    std::int64_t slot_before_d_start = -1;
    std::int64_t slot_before_d_stop = -1;
    std::int64_t slot_before_d_restart = -1;

    const launch::RunReport report = run_file_with_driver(
        req, "detailed CAN lifecycle", [&](DriverContext& dctx) {
            const std::shared_ptr<control::Hub> h = dctx.hub_latch.wait();
            wait_for_intake_ready(dctx.controls, "detailed CAN lifecycle");

            // 1. Initial A (0x100) + B (0x200) -> C observes arbitration & timing.
            eventually(
                [&] {
                    const SlotMap by_slot = group_by_slot(read_hear_log(hear_log));
                    return count_slots_matching(by_slot, -1, {kIdA, kIdB}) >= 4;
                },
                "initial 2-way (0x100, 0x200) slots");

            const control::PeerInfo a_first = connected_peer_of(*h, "A");
            const control::PeerInfo b_init = connected_peer_of(*h, "B");
            const control::PeerInfo c_init = connected_peer_of(*h, "C");
            a_pid_1 = read_pid_file(sub / "A.pid");
            b_pid = read_pid_file(sub / "B.pid");
            c_pid = read_pid_file(sub / "C.pid");
            require(a_first.first_step == std::optional<SimTime>(SimTime{}), "initial A first_step must be 0");
            require(b_init.first_step == std::optional<SimTime>(SimTime{}), "initial B first_step must be 0");
            require(c_init.first_step == std::optional<SimTime>(SimTime{}), "initial C first_step must be 0");

            // 2. Individual stop of initial required A -> B runs solo at +222 us (no phantom A delay).
            const SyncPeerStopResult stop_a =
                sync_peer_stop(dctx.controls, "A", a_first.connection_id, a_first.incarnation);
            require(stop_a.intake.accepted_for_watch && stop_a.decision && stop_a.decision->accepted &&
                        stop_a.outcome && stop_a.outcome->completion == runner::PeerStopCompletion::Stopped,
                    "individual stop of A did not complete as Stopped");
            eventually([&] { return !process_alive(a_pid_1); }, "OS reap of A gen 1");
            fs::remove(sub / "A.pid", ec);

            slot_before_a_stop = max_slot_of(group_by_slot(read_hear_log(hear_log)));
            eventually(
                [&] {
                    const SlotMap by_slot = group_by_slot(read_hear_log(hear_log));
                    return count_slots_matching(by_slot, slot_before_a_stop, {kIdB}) >= 4;
                },
                "solo 0x200 slots while A is stopped");
            verify_step_continuity(*h, "B", "while A stopped");
            verify_step_continuity(*h, "C", "while A stopped");

            // 3. Same-name restart of A (gen 2) -> A reclaims arbitration ahead of B.
            slot_before_a_restart = max_slot_of(group_by_slot(read_hear_log(hear_log)));
            const auto occ_bc = occupants_of(fixed_cfg, results_map, {"B", "C"});
            const auto a_second =
                start_registered_peer(dctx.controls, fixed_cfg, sub, "A", occ_bc, "restart A gen 2").outcome.value();
            a_pid_2 = read_pid_file(sub / "A.pid");
            require(a_pid_2 != a_pid_1 && a_second.connection_id > a_first.connection_id &&
                        a_second.incarnation != a_first.incarnation,
                    "restarted A must have new PID, connection_id, and incarnation");
            verify_late_join_step(*h, "A", a_second, a_pid_2, "restarted A");

            eventually(
                [&] {
                    const SlotMap by_slot = group_by_slot(read_hear_log(hear_log));
                    return count_slots_matching(by_slot, slot_before_a_restart, {kIdA, kIdB}) >= 3;
                },
                "post-restart 2-way (0x100, 0x200) slots");

            // 4. Late-join optional D (0x180) -> arbitrates strictly between A (0x100) and B (0x200).
            slot_before_d_start = max_slot_of(group_by_slot(read_hear_log(hear_log)));
            const auto occ_abc = occupants_of(fixed_cfg, results_map, {"A", "B", "C"});
            const auto d_first =
                start_registered_peer(dctx.controls, fixed_cfg, sub, "D", occ_abc, "late-join D gen 1", {}, &results_map)
                    .outcome.value();
            d_pid_1 = read_pid_file(sub / "D.pid");
            verify_late_join_step(*h, "D", d_first, d_pid_1, "late-join D");

            eventually(
                [&] {
                    const SlotMap by_slot = group_by_slot(read_hear_log(hear_log));
                    return count_slots_matching(by_slot, slot_before_d_start, {kIdA, kIdD, kIdB}) >= 3;
                },
                "3-way (0x100, 0x180, 0x200) slots with D gen 1");

            // 5. Individual stop of late-joined D -> bus returns to 2-way (0x100, 0x200).
            const SyncPeerStopResult stop_d =
                sync_peer_stop(dctx.controls, "D", d_first.connection_id, d_first.incarnation);
            require(stop_d.intake.accepted_for_watch && stop_d.decision && stop_d.decision->accepted &&
                        stop_d.outcome && stop_d.outcome->completion == runner::PeerStopCompletion::Stopped,
                    "individual stop of D did not complete as Stopped");
            eventually([&] { return !process_alive(d_pid_1); }, "OS reap of D gen 1");
            fs::remove(sub / "D.pid", ec);

            slot_before_d_stop = max_slot_of(group_by_slot(read_hear_log(hear_log)));
            eventually(
                [&] {
                    const SlotMap by_slot = group_by_slot(read_hear_log(hear_log));
                    return count_slots_matching(by_slot, slot_before_d_stop, {kIdA, kIdB}) >= 3;
                },
                "2-way (0x100, 0x200) slots after D stopped");

            // 6. Same-name restart of D (gen 2) -> 3-way arbitration resumes cleanly.
            slot_before_d_restart = max_slot_of(group_by_slot(read_hear_log(hear_log)));
            const auto d_second =
                start_registered_peer(dctx.controls, fixed_cfg, sub, "D", occ_abc, "restart D gen 2").outcome.value();
            d_pid_2 = read_pid_file(sub / "D.pid");
            require(d_pid_2 != d_pid_1 && d_second.connection_id > d_first.connection_id &&
                        d_second.incarnation != d_first.incarnation,
                    "restarted D must have new PID, connection_id, and incarnation");
            verify_late_join_step(*h, "D", d_second, d_pid_2, "restarted D");

            eventually(
                [&] {
                    const SlotMap by_slot = group_by_slot(read_hear_log(hear_log));
                    return count_slots_matching(by_slot, slot_before_d_restart, {kIdA, kIdD, kIdB}) >= 3;
                },
                "3-way (0x100, 0x180, 0x200) slots with D gen 2");

            verify_step_continuity(*h, "B", "before whole-run stop");
            verify_step_continuity(*h, "C", "before whole-run stop");

            // 7. Whole-run stop.
            dctx.stop();
        });

    require(report.ok(), "detailed CAN lifecycle run failed: " + report.message());
    for (const long pid : {a_pid_1, a_pid_2, b_pid, c_pid, d_pid_1, d_pid_2})
    {
        eventually([&] { return !process_alive(pid); }, "OS exit of pid " + std::to_string(pid));
    }

    const std::vector<HearEntry> entries = read_hear_log(hear_log);
    verify_slot_arbitration_and_timing(entries, frame_dur_ns, "lifecycle");
    const SlotMap by_slot = group_by_slot(entries);
    verify_continuous_sequence(by_slot, kIdB, "lifecycle surviving B");
    verify_restarted_generations(by_slot, kIdA, 2, "lifecycle restarted A");
    verify_restarted_generations(by_slot, kIdD, 2, "lifecycle late-join/restarted D");
    require(count_slots_matching(by_slot, slot_before_a_stop, {kIdB}) >= 4, "missing solo B phase");
    require(count_slots_matching(by_slot, slot_before_a_restart, {kIdA, kIdB}) >= 3, "missing A gen 2 phase");
    require(count_slots_matching(by_slot, slot_before_d_start, {kIdA, kIdD, kIdB}) >= 3, "missing D gen 1 phase");
    require(count_slots_matching(by_slot, slot_before_d_stop, {kIdA, kIdB}) >= 3, "missing post-D 2-way phase");
    require(count_slots_matching(by_slot, slot_before_d_restart, {kIdA, kIdD, kIdB}) >= 3, "missing D gen 2 phase");
}

// ============================================================================
// Part 2: Optional and required sudden death (SIGKILL / TerminateProcess)
// under active in-process detailed CAN simulation.
// ============================================================================
void detailed_can_sudden_death_optional_and_required(const fs::path& ecu, const fs::path&, const fs::path& dir)
{
    const std::int64_t frame_dur_ns = classic_std_8byte_duration_ns(kBitrate);

    // Subcase 2a: optional D sudden death in TRUE autonomous_batch_start == true mode ->
    // run survives, arbitration & sequence continue cleanly.
    {
        const TempDir sub_dir(dir, "dcan_kill_optional");
        const fs::path& sub = sub_dir.path;
        const fs::path hear_log = sub / "C_heard.csv";

        write_file_atomic(sub / "A.behaviour",
                          "pid\ncan-bitrate CAN0 500000\ntalk-id CAN0 0x100 std 8\nstep-variables\n");
        write_file_atomic(sub / "B.behaviour",
                          "pid\ncan-bitrate CAN0 500000\ntalk-id CAN0 0x200 std 8\nstep-variables\n");
        write_file_atomic(sub / "C.behaviour",
                          "pid\ncan-bitrate CAN0 500000\nhear-log CAN0 C_heard.csv\nstep-variables\n");
        write_file_atomic(sub / "D.behaviour",
                          "pid\ncan-bitrate CAN0 500000\ntalk-id CAN0 0x180 std 8\nstep-variables\n");

        write_sim_yaml(sub, ecu,
                       {{"A", true, true}, {"B", true, true}, {"C", true, true}, {"D", true, true}},
                       {"CAN0"}, static_cast<int>(kSimStepMs));

        // The controller waits only for required participants. Keep time at step 0
        // until optional D has run its first step, as autonomous batch startup requires.
        launch::RunRequest req = detailed_can_request(sub);
        req.intent.start_paused = true;
        launch::Checked checked = launch::check_file(req);
        require(checked.passed() && checked.config.has_value(),
                "Subcase 2a check_file failed: " + launch::format_text(checked));
        require(checked.config->participants.size() == 4 && checked.config->participants[3].name == "D",
                "Subcase 2a expected participant[3] == 'D'");
        checked.config->participants[3].required = false;

        const runner::RunChoices choices = launch::run_choices(req);
        runner::RunPlan plan = runner::plan_run(checked, nullptr, sub, choices, {}, /*control_server=*/false);
        require(plan.detailed_can && plan.autonomous_batch_start,
                "Subcase 2a must run with detailed_can == true and autonomous_batch_start == true");

        long a_pid = 0;
        long b_pid = 0;
        long c_pid = 0;
        long d_pid = 0;
        std::int64_t slot_after_d_kill = -1;

        const launch::RunReport report = run_with_driver(
            req.intent.start_paused, /*control_server=*/false,
            [&](runner::RunObservers& obs, launch::RunLent& lent) {
                lent.controls->set_phase(runner::Phase::Checking);
                lent.controls->set_time_lock(checked.time_lock);
                launch::RunReport rep;
                rep.check = checked;
                runner::detail::Runner r(std::move(plan), obs, nullptr, *lent.controls);
                require(r.prepare() != nullptr, "Subcase 2a Runner::prepare returned null");
                rep.run = r.run({});
                rep.findings = runner::assess_run(*rep.run);
                lent.controls->set_phase(runner::Phase::Ended);
                return rep;
            },
            [&](DriverContext& dctx) {
                const std::shared_ptr<control::Hub> h = dctx.hub_latch.wait();
                wait_for_intake_ready(dctx.controls, "optional sudden death");
                require(dctx.controls.time().wait_paused(scaled_timeout(30s)) == SimTime{},
                        "optional sudden death: expected initial pause at 0");
                eventually(
                    [&] {
                        const auto d = find_peer_info(*h, "D");
                        return d && d->connected && d->first_step == SimTime{};
                    },
                    "optional D's first step at 0");
                apply_time_cmd(dctx.controls, runner::Command::make("resume"), "resume after D's first step");

                eventually(
                    [&] {
                        const SlotMap by_slot = group_by_slot(read_hear_log(hear_log));
                        return count_slots_matching(by_slot, -1, {kIdA, kIdD, kIdB}) >= 3;
                    },
                    "initial 3-way (0x100, 0x180, 0x200) slots");

                a_pid = read_pid_file(sub / "A.pid");
                b_pid = read_pid_file(sub / "B.pid");
                c_pid = read_pid_file(sub / "C.pid");
                d_pid = read_pid_file(sub / "D.pid");

                force_kill_os_process(d_pid);
                eventually([&] { return !process_alive(d_pid); }, "OS exit of killed optional D");

                slot_after_d_kill = max_slot_of(group_by_slot(read_hear_log(hear_log)));
                eventually(
                    [&] {
                        const SlotMap by_slot = group_by_slot(read_hear_log(hear_log));
                        return count_slots_matching(by_slot, slot_after_d_kill, {kIdA, kIdB}) >= 4;
                    },
                    "post-kill 2-way (0x100, 0x200) slots");

                verify_step_continuity(*h, "A", "after optional D killed");
                verify_step_continuity(*h, "B", "after optional D killed");
                verify_step_continuity(*h, "C", "after optional D killed");
                dctx.stop();
            });

        require(report.ok(), "optional sudden death run must survive and stop cleanly: " + report.message());
        for (const long pid : {a_pid, b_pid, c_pid, d_pid})
        {
            eventually([&] { return !process_alive(pid); }, "OS exit of pid " + std::to_string(pid));
        }

        const std::vector<HearEntry> entries = read_hear_log(hear_log);
        verify_slot_arbitration_and_timing(entries, frame_dur_ns, "optional sudden death");
        const SlotMap by_slot = group_by_slot(entries);
        verify_continuous_sequence(by_slot, kIdA, "optional kill surviving A");
        verify_continuous_sequence(by_slot, kIdB, "optional kill surviving B");
        require(count_slots_matching(by_slot, slot_after_d_kill, {kIdA, kIdB}) >= 4,
                "missing post-kill 2-way slots");
    }

    // Subcase 2b: required A sudden death -> run fails with failed_participant == "A", B/C reaped cleanly.
    {
        const TempDir sub_dir(dir, "dcan_kill_required");
        const fs::path& sub = sub_dir.path;
        const fs::path hear_log = sub / "C_heard.csv";

        write_file_atomic(sub / "A.behaviour",
                          "pid\ncan-bitrate CAN0 500000\ntalk-id CAN0 0x100 std 8\nstep-variables\n");
        write_file_atomic(sub / "B.behaviour",
                          "pid\ncan-bitrate CAN0 500000\ntalk-id CAN0 0x200 std 8\nstep-variables\n");
        write_file_atomic(sub / "C.behaviour",
                          "pid\ncan-bitrate CAN0 500000\nhear-log CAN0 C_heard.csv\nstep-variables\n");

        write_sim_yaml(sub, ecu, {{"A", true, true}, {"B", true, true}, {"C", true, true}},
                       {"CAN0"}, static_cast<int>(kSimStepMs));

        const launch::RunRequest req = detailed_can_request(sub);
        require_planned_autonomous_detailed_can(req, sub, "Subcase 2b required sudden death");

        long a_pid = 0;
        long b_pid = 0;
        long c_pid = 0;

        const launch::RunReport report = run_file_with_driver(
            req, "required sudden death",
            [&](DriverContext& dctx) {
                static_cast<void>(dctx.hub_latch.wait());
                wait_for_intake_ready(dctx.controls, "required sudden death");

                eventually(
                    [&] {
                        const SlotMap by_slot = group_by_slot(read_hear_log(hear_log));
                        return count_slots_matching(by_slot, -1, {kIdA, kIdB}) >= 3;
                    },
                    "initial 2-way (0x100, 0x200) slots before killing A");

                a_pid = read_pid_file(sub / "A.pid");
                b_pid = read_pid_file(sub / "B.pid");
                c_pid = read_pid_file(sub / "C.pid");

                force_kill_os_process(a_pid);
                // Do not call dctx.stop(): Runner must abort on required A death.
            },
            /*expect_ok=*/false);

        require(!report.ok() && report.run.has_value(), "required sudden death must fail with RunOutcome");
        require(report.run->end.failed_participant == "A",
                "expected failed_participant == 'A', got '" + report.run->end.failed_participant + "'");
        for (const long pid : {a_pid, b_pid, c_pid})
        {
            eventually([&] { return !process_alive(pid); }, "OS exit of pid " + std::to_string(pid));
        }

        const std::vector<HearEntry> entries = read_hear_log(hear_log);
        verify_slot_arbitration_and_timing(entries, frame_dur_ns, "required sudden death");
    }
}

// ============================================================================
// Part 3: Safety guards (fault exclusion, manual/non-described exclusion,
// validate_in_process_can_simulator) and ConnectionOf / RunCanSimulator
// lifetime teardown under close-deadline overrun and early cancel.
// ============================================================================
void detailed_can_guards_and_connection_lifetime(const fs::path& ecu, const fs::path&, const fs::path& dir)
{
    const TempDir sub_dir(dir, "dcan_guards");
    const fs::path& sub = sub_dir.path;

    // 3a. Fault + detailed_can rejected in plan_run() and plan_individual_initial_run();
    //     static fault run (detailed_can = false) still works with autonomous_batch_start = false.
    {
        write_file_atomic(sub / "A.behaviour", "pid\ntalk-id CAN0 0x100 std 8\nstep-variables\n");
        write_sim_yaml(sub, ecu, {{"A", true, true}}, {"CAN0"}, static_cast<int>(kSimStepMs));

        const CheckedOccupants checked = check_sim_occupants(sub);
        config::CheckReport report;
        report.file = process::shown_path(sub / "sim.yaml");
        report.config = checked.config;
        report.participants.push_back(checked.results.at("A"));
        config::RunTiming timing;
        timing.time_step_ms = kSimStepMs;
        timing.time_step_written = true;
        timing.late_tolerance_ms = config::kDefaultLateToleranceMs;
        report.run_timing = timing;
        const runner::RunChoices default_choices;
        report.start_timeout_ms = default_choices.start_timeout_ms;
        report.stop_timeout_ms = default_choices.stop_timeout_ms;

        config::CanFaultConfig fault;
        fault.network = "CAN0";
        fault.participant = "A";
        fault.direction = config::CanFaultDirection::Tx;
        fault.from_ms = 10;
        fault.until_ms = 20;

        runner::RunChoices dcan_with_fault;
        dcan_with_fault.detailed_can = true;
        dcan_with_fault.faults.push_back(fault);
        dcan_with_fault.can_bus_simulator_executable = fs::path("vehicle_sil_can_bus_simulator");

        bool plan_threw = false;
        try
        {
            static_cast<void>(runner::plan_run(report, nullptr, sub, dcan_with_fault));
        }
        catch (const std::invalid_argument&)
        {
            plan_threw = true;
        }
        require(plan_threw, "plan_run must reject detailed_can = true combined with selective CAN faults");

        runner::IndividualInitialStartInput init_input;
        init_input.file = report.file;
        init_input.fixed_config = checked.config;
        init_input.participant_base = sub;
        init_input.effective_participant = checked.config.participants.front();
        init_input.result = checked.results.at("A");
        init_input.working_directory = process::shown_path(sub);
        init_input.initial_timing = *report.run_timing;

        bool init_threw = false;
        try
        {
            static_cast<void>(runner::plan_individual_initial_run(init_input, dcan_with_fault));
        }
        catch (const std::invalid_argument&)
        {
            init_threw = true;
        }
        require(init_threw,
                "plan_individual_initial_run must reject detailed_can = true combined with selective CAN faults");

        // Adjacent static path: detailed_can = false with faults succeeds with autonomous_batch_start = false.
        runner::RunChoices static_fault;
        static_fault.detailed_can = false;
        static_fault.faults.push_back(fault);
        static_fault.can_bus_simulator_executable = fs::path("vehicle_sil_can_bus_simulator");
        const runner::RunPlan static_plan = runner::plan_run(report, nullptr, sub, static_fault);
        require(!static_plan.detailed_can && !static_plan.autonomous_batch_start && static_plan.faults.size() == 1,
                "classic static fault plan must keep detailed_can=false and autonomous_batch_start=false");

        // Manual / non-described participant with detailed_can = true blocks autonomous_batch_start.
        config::CheckReport manual_report = report;
        manual_report.config->participants[0].manual = true;
        runner::RunChoices dcan_only;
        dcan_only.detailed_can = true;
        const runner::RunPlan manual_plan = runner::plan_run(manual_report, nullptr, sub, dcan_only);
        require(manual_plan.detailed_can && !manual_plan.autonomous_batch_start,
                "manual participant must disable autonomous_batch_start under detailed_can");

        config::CheckReport undescribed_report = report;
        undescribed_report.config->participants[0].describe = false;
        const runner::RunPlan undescribed_plan = runner::plan_run(undescribed_report, nullptr, sub, dcan_only);
        require(undescribed_plan.detailed_can && !undescribed_plan.autonomous_batch_start,
                "non-described participant must disable autonomous_batch_start under detailed_can");

        // validate_in_process_can_simulator checks.
        std::string err;
        const std::vector<std::string> nets{"CAN0"};
        require(runner::detail::validate_in_process_can_simulator(checked.config, {}, nets, true, err),
                "expected valid in-process CAN simulator config: " + err);
        require(!runner::detail::validate_in_process_can_simulator(checked.config, {}, {}, true, err),
                "empty can_networks must be rejected");
        std::vector<config::FaultEntry> fault_entries(1);
        fault_entries[0].fault = fault;
        require(!runner::detail::validate_in_process_can_simulator(checked.config, fault_entries, nets, true, err),
                "non-empty faults must be rejected by validate_in_process_can_simulator");
        config::SimulationConfig colliding = checked.config;
        colliding.participants[0].name = runner::kFaultSimulatorName;
        require(!runner::detail::validate_in_process_can_simulator(colliding, {}, nets, true, err),
                "participant name colliding with kFaultSimulatorName must be rejected");
        colliding.participants[0].enabled = false;
        require(!runner::detail::validate_in_process_can_simulator(colliding, {}, nets, true, err),
                "disabled standby participant colliding with kFaultSimulatorName must be rejected");
    }

    // 3b. ConnectionOf + close_connection_within() reverse destruction order (normal & deadline overrun).
    {
        struct OrderLog
        {
            std::mutex mu;
            std::vector<std::string> events;

            void push(std::string s)
            {
                const std::lock_guard lock(mu);
                events.push_back(std::move(s));
            }

            std::vector<std::string> snapshot()
            {
                const std::lock_guard lock(mu);
                return events;
            }
        };

        struct MockHub
        {
            std::shared_ptr<OrderLog> log;
            explicit MockHub(std::shared_ptr<OrderLog> l) : log(std::move(l)) {}
            MockHub(const MockHub&) = delete;
            MockHub& operator=(const MockHub&) = delete;
            MockHub(MockHub&&) = delete;
            MockHub& operator=(MockHub&&) = delete;
            ~MockHub() { log->push("hub"); }
        };

        struct MockPart
        {
            std::shared_ptr<OrderLog> log;
            std::string label;
            std::function<void()> on_destroy{};
            MockPart(std::shared_ptr<OrderLog> l, std::string name, std::function<void()> cb = {}) :
              log(std::move(l)), label(std::move(name)), on_destroy(std::move(cb))
            {
            }
            MockPart(const MockPart&) = delete;
            MockPart& operator=(const MockPart&) = delete;
            MockPart(MockPart&&) = delete;
            MockPart& operator=(MockPart&&) = delete;
            ~MockPart()
            {
                if (on_destroy)
                {
                    on_destroy();
                }
                log->push(label);
            }
        };

        using TestConn = runner::detail::ConnectionOf<MockHub, MockPart, MockPart, MockPart, MockPart>;
        const std::vector<std::string> expected_order{"transport", "can_simulator", "controller", "registry"};

        // Normal close.
        {
            auto log = std::make_shared<OrderLog>();
            auto hub = std::make_shared<MockHub>(log);
            auto conn = std::make_shared<TestConn>(hub);
            conn->registry = std::make_unique<MockPart>(log, "registry");
            conn->controller = std::make_unique<MockPart>(log, "controller");
            conn->can_simulator = std::make_unique<MockPart>(log, "can_simulator");
            conn->transport = std::make_unique<MockPart>(log, "transport");

            const auto left = runner::detail::close_connection_within(
                std::move(conn), 5s, 5ms, [] { return false; });
            require(!left.has_value(), "normal ConnectionOf close must finish within limit");
            require(log->snapshot() == expected_order,
                    "normal ConnectionOf close must destroy transport -> can_simulator -> controller -> registry");
        }

        // Deadline-overrun close: closing thread outlives caller scope and still destroys in strict reverse order.
        {
            auto log = std::make_shared<OrderLog>();
            auto entered = std::make_shared<std::promise<void>>();
            auto entered_f = entered->get_future();
            auto release = std::make_shared<std::promise<void>>();
            auto release_f = release->get_future().share();
            std::shared_ptr<MockHub> external_hub_holder;

            std::optional<runner::detail::CloseLeft> left;
            {
                auto hub = std::make_shared<MockHub>(log);
                external_hub_holder = hub;
                auto conn = std::make_shared<TestConn>(hub);
                conn->registry = std::make_unique<MockPart>(log, "registry");
                conn->controller = std::make_unique<MockPart>(log, "controller");
                conn->can_simulator = std::make_unique<MockPart>(
                    log, "can_simulator", [entered, release_f] {
                        entered->set_value();
                        release_f.wait();
                    });
                conn->transport = std::make_unique<MockPart>(log, "transport");

                left = runner::detail::close_connection_within(
                    std::move(conn), 50ms, 5ms, [] { return false; });
                require(left.has_value(), "blocked CanSimulator close must trigger deadline overrun");
                require(entered_f.wait_for(scaled_timeout(5s)) == std::future_status::ready,
                        "closing thread did not enter CanSimulator destructor");
                // Caller scope exits here while closing thread is still blocked in can_simulator dtor.
            }

            // Transport must already be gone; controller, registry, and hub must still be alive.
            {
                const auto mid = log->snapshot();
                require(mid == std::vector<std::string>{"transport"},
                        "only transport should be destroyed while blocked inside can_simulator dtor");
            }

            release->set_value();
            eventually(
                [&] { return log->snapshot() == expected_order && external_hub_holder.use_count() == 1; },
                "detached closing thread finishes reverse teardown and releases hub");
            external_hub_holder.reset();
            require(log->snapshot() == std::vector<std::string>{"transport", "can_simulator", "controller", "registry", "hub"},
                    "hub must be destroyed last after all SIL Kit parts");
        }
    }

    // 3c. RunCanSimulator early cancel, idempotent stop, and real close_connection_within()
    //     deadline-overrun teardown (detached closing thread destroys RunCanSimulator after caller scope exits).
    {
        auto registry = SilKit::Vendor::Vector::CreateSilKitRegistry(
            SilKit::Config::ParticipantConfigurationFromString(std::string(default_registry_configuration())));
        const std::string uri = registry->StartListening("silkit://127.0.0.1:0");

        runner::detail::RunCanSimulatorOptions opts;
        opts.participant_name = runner::kFaultSimulatorName;
        opts.registry_uri = uri;
        opts.time_step_ms = kSimStepMs;
        opts.can_networks = {"CAN0"};
        opts.autonomous_batch_start = true;
        opts.controller_name = config::kControllerName;

        auto sim = std::make_unique<runner::detail::RunCanSimulator>(std::move(opts));
        sim->start_async();
        sim->stop();
        sim->stop(); // idempotent
        sim.reset();
        registry.reset();
    }
    {
        struct NoopHub
        {
        };
        struct NoopPart
        {
        };
        using RealCanSimConn =
            runner::detail::ConnectionOf<NoopHub, SilKit::Vendor::Vector::ISilKitRegistry, NoopPart, NoopPart,
                                         runner::detail::RunCanSimulator>;

        auto entered = std::make_shared<std::promise<void>>();
        auto entered_f = entered->get_future();
        auto release = std::make_shared<std::promise<void>>();
        auto release_f = release->get_future().share();
        struct ReleaseOnExit
        {
            std::shared_ptr<std::promise<void>> p;
            bool released = false;
            void release_now() noexcept
            {
                if (!released && p)
                {
                    released = true;
                    p->set_value();
                }
            }
            ~ReleaseOnExit() noexcept { release_now(); }
        } release_guard{release};
        std::weak_ptr<NoopHub> weak_hub;

        std::optional<runner::detail::CloseLeft> left;
        {
            auto hub = std::make_shared<NoopHub>();
            weak_hub = hub;
            auto conn = std::make_shared<RealCanSimConn>(std::move(hub));
            conn->registry = SilKit::Vendor::Vector::CreateSilKitRegistry(
                SilKit::Config::ParticipantConfigurationFromString(std::string(default_registry_configuration())));
            const std::string uri = conn->registry->StartListening("silkit://127.0.0.1:0");

            runner::detail::RunCanSimulatorOptions opts;
            opts.participant_name = runner::kFaultSimulatorName;
            opts.registry_uri = uri;
            opts.time_step_ms = kSimStepMs;
            opts.can_networks = {"CAN0"};
            opts.autonomous_batch_start = true;
            opts.controller_name = config::kControllerName;

            conn->can_simulator = std::make_unique<runner::detail::RunCanSimulator>(std::move(opts));
            conn->can_simulator->start_async();

            // Gate inside before_close + delay (80 ms) > limit (50 ms) guarantees deterministic
            // deadline overrun even under loaded/sanitizer scheduling: the detached closing thread
            // destroys the real RunCanSimulator + registry AFTER this caller scope exits.
            left = runner::detail::close_connection_within(
                std::move(conn), 50ms, 5ms, [] { return false; }, 80ms,
                [entered, release_f](const RealCanSimConn&) {
                    entered->set_value();
                    release_f.wait();
                });
            require(left.has_value(),
                    "real RunCanSimulator close with delay > limit must trigger deadline overrun");
            require(entered_f.wait_for(scaled_timeout(5s)) == std::future_status::ready,
                    "detached closing thread did not start before caller scope exit");
            // Caller scope exits here while detached closing thread still owns RunCanSimulator + registry.
        }

        require(!weak_hub.expired(),
                "detached closing thread must still own real RunCanSimulator + registry after caller scope exits");
        release_guard.release_now();
        eventually([&] { return weak_hub.expired(); },
                   "detached closing thread finishes tearing down real RunCanSimulator and registry");
    }
}

} // namespace

static int run_case(int argc, char** argv)
{
    if (argc != 5)
    {
        std::fprintf(stderr, "usage: %s <test ECU> <scratch dir> <process helper> <part>\n", argv[0]);
        return 2;
    }
    const fs::path ecu = process::path_from_utf8(argv[1]);
    const fs::path scratch = process::path_from_utf8(argv[2]);
    const fs::path helper = process::path_from_utf8(argv[3]);
    const std::string part = argv[4];
    fs::create_directories(scratch);

    try
    {
        if (part == "detailed_can_lifecycle_arbitration_and_timing")
        {
            detailed_can_lifecycle_arbitration_and_timing(ecu, helper, scratch);
        }
        else if (part == "detailed_can_sudden_death_optional_and_required")
        {
            detailed_can_sudden_death_optional_and_required(ecu, helper, scratch);
        }
        else if (part == "detailed_can_guards_and_connection_lifetime")
        {
            detailed_can_guards_and_connection_lifetime(ecu, helper, scratch);
        }
        else
        {
            std::fprintf(stderr, "unknown test part: %s\n", part.c_str());
            return 2;
        }
        return 0;
    }
    catch (const std::exception& e)
    {
        std::fprintf(stderr, "FAIL [%s]: %s\n", part.c_str(), e.what());
        return 1;
    }
}

int main(int argc, char** argv)
{
    vehicle_sil::test::FailureTrace capture("launch_detailed_can", argc > 1 ? argv[argc - 1] : "unknown");
    return capture.finish(run_case(argc, argv));
}
