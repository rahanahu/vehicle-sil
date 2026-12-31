// SPDX-License-Identifier: MIT
//
// End-to-end integration tests for mid-run individual ECU late-join, same-name restart,
// standby/initial-individual/fixed-config rejection, capability/failure reaping, and paused
// lifecycle races.
//
// usage: vehicle_sil_launch_late_join_test <test ECU executable> <scratch directory> <process helper> <part>
#include "failure_trace.hpp"
#include "launch_late_join_support.hpp"
#include "time_commands_internal.hpp"
#include "usecases/sha256.hpp"
#include "vehicle_sil/scenario/timeline.hpp"

namespace {

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::launch_late_join_test;

launch::RunRequest recording(const fs::path& dir, bool paused = false)
{
    auto request = sim_of(dir, paused);
    request.intent.record_events = true;
    request.host.timeline = process::utf8_from_path(dir / "events.timeline.json");
    return request;
}

std::vector<std::string> confirmations(const launch::RunReport& report, std::string_view participant)
{
    require(report.run && report.run->scenario.timeline_record, "missing ECU event recording");
    std::vector<std::string> result;
    for (const auto& event : report.run->scenario.timeline_record->events())
    {
        if (event.participant == participant && event.text.starts_with("Runner: "))
        {
            result.push_back(event.text);
        }
    }
    return result;
}

constexpr auto started = "Runner: ECU start confirmed";
constexpr auto stopped = "Runner: ECU stop confirmed";

bool peer_healthy(const control::Hub& hub, const control::PeerInfo& expected, long pid)
{
    if (!process_alive(pid))
    {
        return false;
    }
    const auto cur = find_peer_info(hub, expected.participant);
    return cur.has_value() && cur->connected && cur->connection_id == expected.connection_id &&
           (expected.incarnation.empty() || cur->incarnation == expected.incarnation);
}

std::string format_runner_intake_diagnostics(std::string_view reason, const runner::StopRequests& stops,
                                             runner::RunControls& controls, const control::Hub& hub,
                                             const control::PeerInfo& expected_a, long a_pid,
                                             const control::PeerInfo& expected_b, long b_pid)
{
    runner::Phase phase = runner::Phase::Checking;
    runner::ControlStage stage = runner::ControlStage::SettingUp;
    bool stop_requested = false;
    int stop_count = 0;
    int stop_first = 0;
    bool time_cmd_stop = false;
    controls.time().look([&](const runner::TimeFacts& facts) {
        phase = controls.phase();
        stage = facts.situation.stage;
        stop_requested = stops.requested();
        stop_count = stops.count();
        stop_first = stops.first();
        time_cmd_stop = runner::detail::TimeCommandsAccess::stop_requested(controls.time());
    });

    const char* stage_name = stage == runner::ControlStage::Attached   ? "attached"
                             : stage == runner::ControlStage::Detached ? "detached"
                                                                       : "setting_up";
    const std::string stopped_by = controls.state().stopped_by;
    const std::string first_source = stop_first != 0 ? runner::stop_source_name(stop_first) : std::string{};

    std::ostringstream oss;
    oss << "runner peer-stop intake not ready (" << reason << "): phase=" << runner::phase_name(phase)
        << ", stage=" << stage_name << ", stop_requests={requested=" << (stop_requested ? "true" : "false")
        << ", count=" << stop_count << ", first=" << stop_first;
    if (!first_source.empty())
    {
        oss << " (" << first_source << ")";
    }
    oss << "}, time_cmd_stop=" << (time_cmd_stop ? "true" : "false");
    if (!stopped_by.empty())
    {
        oss << ", stopped_by=\"" << stopped_by << "\"";
    }
    oss << ", children=[";
    auto append_peer = [&](const control::PeerInfo& expected, long pid) {
        const bool alive = process_alive(pid);
        const auto cur = find_peer_info(hub, expected.participant);
        oss << expected.participant << "{pid=" << pid << ", alive=" << (alive ? "true" : "false")
            << ", hub_connected=" << (cur && cur->connected ? "true" : "false")
            << ", expected_conn_id=" << expected.connection_id << ", hub_conn_id=";
        if (!cur)
        {
            oss << "missing";
        }
        else
        {
            oss << cur->connection_id;
            if (!expected.incarnation.empty() && cur->incarnation != expected.incarnation)
            {
                oss << ", incarnation_mismatch=true";
            }
        }
        oss << "}";
    };
    append_peer(expected_a, a_pid);
    oss << ", ";
    append_peer(expected_b, b_pid);
    oss << "]";
    return oss.str();
}

/// Waits boundedly until the Runner publishes Phase::Running while Attached with no global stop
/// requested, so individual peer-stop intake is open before the first request_peer_stop().
void wait_for_runner_peer_op_intake_ready(const runner::StopRequests& stops, runner::RunControls& controls,
                                          const control::Hub& hub, const control::PeerInfo& expected_a, long a_pid,
                                          const control::PeerInfo& expected_b, long b_pid,
                                          std::chrono::milliseconds timeout = 30s)
{
    const auto deadline = std::chrono::steady_clock::now() + scaled_timeout(timeout);
    for (;;)
    {
        runner::Phase phase = runner::Phase::Checking;
        runner::ControlStage stage = runner::ControlStage::SettingUp;
        bool stop_requested = false;
        bool time_cmd_stop = false;
        controls.time().look([&](const runner::TimeFacts& facts) {
            phase = controls.phase();
            stage = facts.situation.stage;
            stop_requested = stops.requested();
            time_cmd_stop = runner::detail::TimeCommandsAccess::stop_requested(controls.time());
        });

        if (stop_requested || time_cmd_stop)
        {
            require(false, format_runner_intake_diagnostics("preceding global stop", stops, controls, hub, expected_a,
                                                            a_pid, expected_b, b_pid));
        }
        if (phase == runner::Phase::Stopping || phase == runner::Phase::Ended ||
            stage == runner::ControlStage::Detached)
        {
            require(false, format_runner_intake_diagnostics("run ended or detached", stops, controls, hub, expected_a,
                                                            a_pid, expected_b, b_pid));
        }
        if (!peer_healthy(hub, expected_a, a_pid) || !peer_healthy(hub, expected_b, b_pid))
        {
            require(false, format_runner_intake_diagnostics("child exited or disconnected", stops, controls, hub,
                                                            expected_a, a_pid, expected_b, b_pid));
        }
        if (phase == runner::Phase::Running && stage == runner::ControlStage::Attached)
        {
            return;
        }
        if (std::chrono::steady_clock::now() >= deadline)
        {
            require(false, format_runner_intake_diagnostics("deadline expired", stops, controls, hub, expected_a,
                                                            a_pid, expected_b, b_pid));
        }
        std::this_thread::sleep_for(5ms);
    }
}

// ============================================================================
// Part 1: Pure-SIL FreeRun simple-CAN stop, B continuation, same-name restart,
// initial_inputs once, stale write/stop rejection, reconnect vs restart gen,
// bidirectional CAN resume, and built-in bus gate variables intact/functional.
// ============================================================================
void freerun_simple_can_stop_and_same_name_restart(const fs::path& ecu, const fs::path&, const fs::path& dir)
{
    const TempDir sub_dir(dir, "freerun_simple_can");
    const fs::path& sub = sub_dir.path;
    std::error_code ec;

    write_file_atomic(sub / "A.behaviour", "pid\ntalk CAN0\nhear-count CAN0\nstep-variables\nrange-variables\n");
    write_file_atomic(sub / "B.behaviour", "pid\ntalk CAN0\nhear-count CAN0\nstep-variables\nrange-variables\n");
    write_sim_yaml(sub, ecu, {{"A"}, {"B"}}, {"CAN0"});

    const CheckedOccupants checked = check_sim_occupants(sub);
    const config::SimulationConfig& fixed_cfg = checked.config;

    auto request = recording(sub);
    request.intent.record = {"A.step_count", "B.step_count"};
    // Pace FreeRun at 1x real time so unthrottled 10 ms stepping cannot evict the pre-restart
    // window past TimelineLimits::points_per_series under CI load; every B sample from t = 0
    // across A's stop and restart remains retained and verified.
    request.intent.speed = std::optional<double>(1.0);
    const auto report = run_file_with_driver(request, "Part 1", [&](DriverContext& dctx) {
        const std::shared_ptr<control::Hub> h = dctx.hub_latch.wait();

        // 1. Wait for initial bidirectional CAN between A and B.
        eventually(
            [&] {
                const auto sa = try_int_value(*h, "A", "step_count");
                const auto sb = try_int_value(*h, "B", "step_count");
                const auto ha = try_int_value(*h, "A", "heard_frames");
                const auto hb = try_int_value(*h, "B", "heard_frames");
                return sa && *sa >= 3 && sb && *sb >= 3 && ha && *ha >= 2 && hb && *hb >= 2;
            },
            "initial bidirectional CAN between A and B");

        const control::PeerInfo old_a = connected_peer_of(*h, "A");
        const control::PeerInfo init_b = connected_peer_of(*h, "B");
        const long old_a_pid = read_pid_file(sub / "A.pid");
        const long b_pid = read_pid_file(sub / "B.pid");
        const std::uint64_t old_a_gen = peer_generation_of(*h, "A", old_a.connection_id, old_a.incarnation);
        require(old_a_gen == 1, "expected initial A generation == 1");
        require(old_a.first_step == std::optional<SimTime>(SimTime{}), "initial A first_step must be 0");

        // In normal FreeRun without a step-0 startup guard, initial CAN frames can arrive while
        // the Runner is still in Phase::Waiting before RunStart publishes Phase::Running. Wait for
        // Runner intake readiness before issuing the single individual peer stop request.
        wait_for_runner_peer_op_intake_ready(dctx.stops, dctx.controls, *h, old_a, old_a_pid, init_b, b_pid);

        // 2. Individually stop first-started A and confirm OS reap.
        const SyncPeerStopResult stop_a = sync_peer_stop(dctx.controls, "A", old_a.connection_id, old_a.incarnation);
        if (!stop_a.intake.accepted_for_watch)
        {
            require(false, "stop A intake rejected [" + std::to_string(static_cast<int>(stop_a.intake.rejection)) +
                               "]: " + stop_a.intake.detail + "; " +
                               format_runner_intake_diagnostics("intake rejected after readiness", dctx.stops,
                                                                dctx.controls, *h, old_a, old_a_pid, init_b, b_pid));
        }
        require(stop_a.decision && stop_a.decision->accepted, "stop A decision rejected");
        require(stop_a.outcome && stop_a.outcome->completion == runner::PeerStopCompletion::Stopped,
                "stop A did not complete as Stopped");
        eventually([&] { return !process_alive(old_a_pid); }, "OS reap of old A PID");
        {
            const auto a_after = find_peer_info(*h, "A");
            require(!a_after || !a_after->connected, "stopped A must not remain connected in Hub");
        }
        fs::remove(sub / "A.pid", ec);

        // 3. Verify B continues computing, maintains its 10 ms period, and keeps CAN TX active while A is stopped.
        const std::int64_t b_steps_0 = int_value_of(*h, "B", "step_count");
        const std::int64_t b_last_0 = int_value_of(*h, "B", "last_step_ms");
        eventually(
            [&] {
                const auto bs = try_int_value(*h, "B", "step_count");
                const auto bl = try_int_value(*h, "B", "last_step_ms");
                return bs && *bs >= b_steps_0 + 5 && bl && *bl > b_last_0;
            },
            "B continuation while A is stopped");
        {
            const control::PeerInfo b_now = connected_peer_of(*h, "B");
            const auto b_snap = h->latest("B");
            require(b_snap != nullptr, "missing B snapshot while A was stopped");
            const auto b_first = int_from_snapshot(b_now, *b_snap, "first_step_ms");
            const auto b_last = int_from_snapshot(b_now, *b_snap, "last_step_ms");
            const auto b_cnt = int_from_snapshot(b_now, *b_snap, "step_count");
            require(b_first && *b_first == 0 && b_cnt && *b_cnt > 1 && b_last &&
                        (*b_last - *b_first) == (*b_cnt - 1) * 10,
                    "B did not maintain its 10 ms step period while A was stopped");
            require(try_bool_value(*h, "B", "ecu.connected") == std::optional<bool>(true),
                    "B ecu.connected must remain true");
            require(try_bool_value(*h, "B", "ecu.bus.CAN0.tx") == std::optional<bool>(true),
                    "B ecu.bus.CAN0.tx must remain true while A is stopped");
            require(b_now.connection_id == init_b.connection_id && b_now.incarnation == init_b.incarnation,
                    "B connection changed while A was stopped");
            require(process_alive(b_pid), "B PID must remain alive while A is stopped");
            require(!dctx.controls.state().paused, "FreeRun must remain unpaused while B runs");
        }

        // 4. Restart A by the same name with initial_inputs (u = 42, u-setter-marker).
        const fs::path u_marker = sub / "A_u_writes.txt";
        write_file_atomic(sub / "A.behaviour",
                          "pid\ntalk CAN0\nhear-count CAN0\nstep-variables\nrange-variables\n"
                          "u-setter-marker " +
                              process::shown_path(u_marker) + "\n");

        const auto occ_b = occupants_of(fixed_cfg, checked.results, {"B"});
        launch::detail::IndividualStartPreparation prep =
            prepare_registered_mid_run(fixed_cfg, sub, "A", occ_b, {control::Write{"u", std::int64_t{42}}});
        require(prep.ready() && prep.prepared.has_value() && prep.prepared->initial_inputs.has_value(),
                "prepare_mid_run_individual_start for A restart failed: " + format_findings(prep.findings));
        {
            launch::detail::InitialInputsHandoff probe = *prep.prepared->initial_inputs;
            const auto first_take = probe.take_once();
            const auto second_take = probe.take_once();
            require(first_take.has_value() && first_take->size() == 1 && !second_take.has_value(),
                    "InitialInputsHandoff::take_once() must yield writes once and then empty");
        }

        const std::int64_t b_heard_before_restart = int_value_of(*h, "B", "heard_frames");
        const SyncPeerStartResult start_a =
            sync_peer_start(dctx.controls, make_runner_start_req(std::move(*prep.prepared), fixed_cfg, sub, occ_b));
        require(start_a.intake.accepted_for_watch, "start A intake rejected: " + start_a.intake.detail);
        require(start_a.decision && start_a.decision->accepted, "start A decision rejected");
        require(start_a.outcome && start_a.outcome->completion == runner::PeerStartCompletion::Started,
                "start A did not complete as Started: " + (start_a.outcome ? start_a.outcome->detail : "none"));

        const control::PeerInfo new_a = connected_peer_of(*h, "A");
        const long new_a_pid = read_pid_file(sub / "A.pid");
        require(new_a.connection_id > old_a.connection_id, "new A connection_id must exceed old");
        require(new_a.incarnation != old_a.incarnation, "new A incarnation must differ from old");
        require(new_a_pid != old_a_pid, "new A PID must differ from old");
        const std::uint64_t new_a_gen = peer_generation_of(*h, "A", new_a.connection_id, new_a.incarnation);
        require(new_a_gen == old_a_gen + 1, "restarted A incarnation_generation must increment");

        eventually(
            [&] {
                const auto sa = try_int_value(*h, "A", "step_count");
                const auto u = try_int_value(*h, "A", "u");
                const auto uw = try_int_value(*h, "A", "u_writes");
                const auto ha = try_int_value(*h, "A", "heard_frames");
                const auto hb = try_int_value(*h, "B", "heard_frames");
                return sa && *sa >= 3 && u && *u == 42 && uw && *uw == 1 && ha && *ha >= 3 && hb &&
                       *hb >= b_heard_before_restart + 3;
            },
            "restarted A initial inputs and resumed bidirectional CAN");
        require(read_file_text(u_marker) == "1\n", "u-setter-marker expected exactly 1 initial write");
        {
            const control::PeerInfo refreshed_a = connected_peer_of(*h, "A");
            require(refreshed_a.first_step.has_value() && *refreshed_a.first_step > SimTime{},
                    "restarted A must observe non-zero first_step");
        }

        // 5. Stale write AND stale request_peer_stop targeting old (old_conn_id, old_incarnation) are BOTH rejected.
        {
            control::OperationRequest stale_write;
            stale_write.writes.push_back(control::PeerWrite{"A", "u", control::Value{std::int64_t{99}}, std::nullopt});
            stale_write.targets.push_back(control::WriteTarget{"A", old_a.incarnation, old_a.connection_id});
            const std::uint64_t seq = h->write_bound_targets(
                std::move(stale_write), {{"A", control::PeerTarget{old_a.connection_id, old_a.incarnation}}});
            const auto res = h->wait_done(seq, scaled_timeout(10s));
            require(res.has_value() && res->targets.size() == 1 &&
                        res->targets[0].status == control::TargetStatus::Invalid &&
                        res->targets[0].applied_writes == std::optional<std::uint32_t>(0),
                    "stale bound write to old A must be rejected with Invalid / 0 applied");
        }
        {
            const SyncPeerStopResult stale_stop =
                sync_peer_stop(dctx.controls, "A", old_a.connection_id, old_a.incarnation);
            require(stale_stop.intake.accepted_for_watch, "stale stop should reach watch arbitration");
            require(stale_stop.decision && !stale_stop.decision->accepted &&
                        stale_stop.decision->rejection == runner::PeerStopRejection::ConnectionMismatch,
                    "stale stop targeting old A must reject with ConnectionMismatch");
            require(stale_stop.outcome && stale_stop.outcome->completion == runner::PeerStopCompletion::Rejected,
                    "stale stop outcome must be Rejected");
        }
        require(int_value_of(*h, "A", "u") == 42 && int_value_of(*h, "A", "u_writes") == 1,
                "stale requests must not mutate new A");
        {
            const control::PeerInfo a_still = connected_peer_of(*h, "A");
            require(a_still.connection_id == new_a.connection_id && a_still.incarnation == new_a.incarnation,
                    "new A connection must remain intact after stale rejections");
        }

        // 6. Verify ecu.connected and ecu.bus.CAN0.{connected,tx,rx} are intact and functional on both A and B.
        for (const std::string& p : {std::string("A"), std::string("B")})
        {
            for (const char* var : {"ecu.connected", "ecu.bus.CAN0.connected", "ecu.bus.CAN0.tx", "ecu.bus.CAN0.rx"})
            {
                require(try_bool_value(*h, p, var) == std::optional<bool>(true), p + "." + var + " must be true");
            }
        }
        {
            control::OperationRequest mute;
            mute.writes.push_back(control::PeerWrite{"A", "ecu.bus.CAN0.tx", control::Value{false}, std::nullopt});
            const auto mute_seq = h->write_bound_targets(
                std::move(mute), {{"A", control::PeerTarget{new_a.connection_id, new_a.incarnation}}});
            const auto mute_res = h->wait_done(mute_seq, scaled_timeout(10s));
            require(mute_res && mute_res->targets.size() == 1 &&
                        mute_res->targets[0].status == control::TargetStatus::Applied,
                    "muting A.ecu.bus.CAN0.tx must apply");
            eventually([&] { return try_bool_value(*h, "A", "ecu.bus.CAN0.tx") == std::optional<bool>(false); },
                       "A.ecu.bus.CAN0.tx reflected false");

            control::OperationRequest unmute;
            unmute.writes.push_back(control::PeerWrite{"A", "ecu.bus.CAN0.tx", control::Value{true}, std::nullopt});
            const auto unmute_seq = h->write_bound_targets(
                std::move(unmute), {{"A", control::PeerTarget{new_a.connection_id, new_a.incarnation}}});
            const auto unmute_res = h->wait_done(unmute_seq, scaled_timeout(10s));
            require(unmute_res && unmute_res->targets.size() == 1 &&
                        unmute_res->targets[0].status == control::TargetStatus::Applied,
                    "unmuting A.ecu.bus.CAN0.tx must apply");
            const std::int64_t hb_after_unmute = int_value_of(*h, "B", "heard_frames");
            eventually(
                [&] {
                    const auto hb = try_int_value(*h, "B", "heard_frames");
                    return try_bool_value(*h, "A", "ecu.bus.CAN0.tx") == std::optional<bool>(true) && hb &&
                           *hb >= hb_after_unmute + 2;
                },
                "B receives CAN frames after A.ecu.bus.CAN0.tx restored");
        }

        dctx.stop();
    });

    require(confirmations(report, "A") == std::vector<std::string>{started, stopped, started},
            "stale operations and whole-run stop must not produce extra A events");
    require(confirmations(report, "B") == std::vector<std::string>{started}, "B must continue without a stop");
    const auto& record = *report.run->scenario.timeline_record;
    require(record.series().size() == 2, "both counters must be recorded");
    const auto& a = record.series()[0];
    const auto& b = record.series()[1];
    require(a.gaps.size() == 1 && a.gaps.front().kind == "generation_changed" && a.gaps.front().before &&
                a.gaps.front().after < *a.gaps.front().before, "A must have a restart gap");
    const auto format_b_series_diagnostics =
        [](const scenario::TimelineRecord::Series& b_series, const scenario::TimelineRecord::Series& a_series,
           std::optional<std::size_t> mismatch_index) {
            auto opt_ns = [](const std::optional<SimTime>& t) -> std::string {
                return t ? std::to_string(t->time_since_epoch().count()) : "null";
            };
            auto fmt_val = [](const control::Value& v) -> std::string {
                if (const auto* iv = std::get_if<std::int64_t>(&v))
                {
                    return std::to_string(*iv);
                }
                if (const auto* dv = std::get_if<double>(&v))
                {
                    return std::to_string(*dv);
                }
                if (const auto* bv = std::get_if<bool>(&v))
                {
                    return *bv ? "true" : "false";
                }
                return "<other>";
            };
            std::ostringstream oss;
            oss << "b.samples.size=" << b_series.samples.size() << " b.sample_count=" << b_series.sample_count
                << " b.dropped=" << b_series.dropped << " b.dropped_from_ns=" << opt_ns(b_series.dropped_from)
                << " b.dropped_before_ns=" << opt_ns(b_series.dropped_before)
                << " b.first_sample_ns=" << opt_ns(b_series.first_sample)
                << " b.last_sample_ns=" << opt_ns(b_series.last_sample) << " b.gaps.size=" << b_series.gaps.size();
            if (!a_series.gaps.empty())
            {
                oss << " a.gap0.after_ns=" << a_series.gaps.front().after.time_since_epoch().count()
                    << " a.gap0.before_ns=" << opt_ns(a_series.gaps.front().before);
            }
            if (mismatch_index && *mismatch_index < b_series.samples.size())
            {
                const std::size_t idx = *mismatch_index;
                const auto& s = b_series.samples[idx];
                const auto expected_count = static_cast<std::int64_t>(idx);
                const SimTime expected_time = SimTime{} + 10ms * expected_count;
                oss << " mismatch{i=" << idx << " expected_time_ns=" << expected_time.time_since_epoch().count()
                    << " actual_time_ns=" << s.first.time_since_epoch().count()
                    << " actual_last_ns=" << s.last.time_since_epoch().count()
                    << " expected_val=" << (expected_count + 1) << " actual_val=" << fmt_val(s.value)
                    << " count=" << s.count << " interval_ns=" << s.interval.count() << "} neighbors=[";
                const std::size_t lo = idx > 0 ? idx - 1 : 0;
                const std::size_t hi = std::min(b_series.samples.size(), idx + 2);
                for (std::size_t k = lo; k < hi; ++k)
                {
                    if (k > lo)
                    {
                        oss << ",";
                    }
                    const auto& nk = b_series.samples[k];
                    oss << "[" << k << "]{first_ns=" << nk.first.time_since_epoch().count()
                        << ",last_ns=" << nk.last.time_since_epoch().count() << ",val=" << fmt_val(nk.value)
                        << ",count=" << nk.count << "}";
                }
                oss << "]";
            }
            return oss.str();
        };

    require(b.gaps.empty() && b.first_sample == SimTime{} && b.last_sample >= a.gaps.front().before,
            "B must continue across the entire restart gap: " + format_b_series_diagnostics(b, a, std::nullopt));
    require(b.dropped == 0 && !b.dropped_from.has_value() && !b.dropped_before.has_value() &&
                b.sample_count == b.samples.size() && !b.samples.empty(),
            "B series must retain every sample without head eviction: " +
                format_b_series_diagnostics(b, a, std::nullopt));
    require(b.samples.front().first <= a.gaps.front().after && b.samples.back().last >= *a.gaps.front().before,
            "B retained samples must span before and after A restart gap: " +
                format_b_series_diagnostics(b, a, std::nullopt));
    for (std::size_t i = 0; i < b.samples.size(); ++i)
    {
        const auto& sample = b.samples[i];
        const auto count = static_cast<std::int64_t>(i);
        const auto* val = std::get_if<std::int64_t>(&sample.value);
        if (sample.count != 1 || sample.first != SimTime{} + 10ms * count || sample.last != sample.first ||
            val == nullptr || *val != count + 1)
        {
            require(false, "B counter must advance by one every 10 ms: " + format_b_series_diagnostics(b, a, i));
        }
    }

    // 7. Focused sub-step on a real control::Hub distinguishing same-generation reconnect vs new-generation restart.
    {
        struct NoopLink final : control::AgentLink
        {
            bool send(const control::Command&) override { return true; }
            void close() override {}
        };
        control::Hub local_hub;
        local_hub.retain_incarnation_history("A");
        require(local_hub.expect_late_join("A"), "expect_late_join on registered peer must succeed");

        control::PeerHello h1;
        h1.participant = "A";
        h1.incarnation = "inc-1";
        h1.virtual_time = true;
        h1.step = 10ms;
        h1.sample_period = 10ms;
        h1.max_pending = 8;
        const control::ConnectionId c1 = local_hub.agent_connected(h1, std::make_shared<NoopLink>());
        local_hub.agent_values(c1, control::Snapshot{SimTime{805ms}, 1, {}});
        const std::uint64_t g1 = peer_generation_of(local_hub, "A", c1, "inc-1");
        require(g1 == 1, "first generation must be 1");
        require(connected_peer_of(local_hub, "A").first_step == std::optional<SimTime>(SimTime{805ms}),
                "first_step must latch on seq==1");

        local_hub.agent_disconnected(c1);
        const control::ConnectionId c2 = local_hub.agent_connected(h1, std::make_shared<NoopLink>());
        require(c2 > c1, "reconnect connection_id must increase");
        require(peer_generation_of(local_hub, "A", c2, "inc-1") == g1,
                "same-incarnation reconnect must keep incarnation_generation");
        require(connected_peer_of(local_hub, "A").first_step == std::optional<SimTime>(SimTime{805ms}),
                "same-incarnation reconnect must preserve first_step");

        control::PeerHello h2 = h1;
        h2.incarnation = "inc-2";
        const control::ConnectionId c3 = local_hub.agent_connected(h2, std::make_shared<NoopLink>());
        require(c3 > c2, "restart connection_id must increase");
        require(peer_generation_of(local_hub, "A", c3, "inc-2") == g1 + 1,
                "new incarnation must increment incarnation_generation");
        require(!connected_peer_of(local_hub, "A").first_step.has_value(),
                "new incarnation must clear first_step until its own seq==1 arrives");
    }
}

// ============================================================================
// Part 2: Defined standby mid-run late-join, initial individual A with [A, B]
// fixed_config-only peer B rejection (0 spawns, A unaffected), A same-name
// restart, and unregistered initial individual Diag same-name restart.
// ============================================================================
void standby_late_join_initial_individual_restart_and_fixed_config_rejection(const fs::path& ecu, const fs::path&,
                                                                             const fs::path& dir)
{
    std::error_code ec;

    // A diagnostic that was never listed in the vehicle must not borrow a standby slot.
    for (const bool fail_after_join : {false, true})
    {
        const TempDir sub_dir(dir, fail_after_join ? "failed_diagnostic" : "attach_diagnostic");
        const fs::path& sub = sub_dir.path;
        write_file_atomic(sub / "B.behaviour", "pid\ntalk CAN0\nhear-count CAN0\nstep-variables\ndiagnostic-reply CAN0\n");
        const auto crash = sub / "crash_diag.go";
        write_file_atomic(sub / "Diag.behaviour",
                          "pid\ntalk Port\nhear-count Port\nstep-variables\ndiagnostic-query Port\nexit-on-file " +
                              process::shown_path(crash) + " 42\n");
        write_sim_yaml(sub, ecu, {{"B"}}, {"CAN0"});
        const CheckedOccupants checked = check_sim_occupants(sub);
        const auto& fixed = checked.config;
        const auto occ = occupants_of(fixed, checked.results, {"B"});
        const fs::path path = sub / "peer.yaml";
        const std::string yaml = "vehicle_sil_peer: 1\nname: Diag\ncommand: [" + yaml_quote(process::shown_path(ecu)) + "]\n";
        write_file_atomic(path, yaml);
        auto asked = sim_of(sub);
        asked.host.timeline = process::shown_path(sub / "diagnostic.timeline.json");
        asked.intent.record_events = true;
        // The test ECUs emit no events. Record B across both joins so the timeline
        // has an observed end and keeps first steps within the recorded interval.
        asked.intent.record = {"B.step_count"};
        std::vector<SimTime> first_steps;
        struct Endpoint final : launch::ControlEndpoint
        {
            std::shared_ptr<launch::PeerControlOps> ops;
            void set_peer_control(std::shared_ptr<launch::PeerControlOps> value) override { ops = std::move(value); }
            runner::ControlServerInfo start(std::shared_ptr<control::Hub>) override { return {"inproc://test"}; }
            void end() override {}
        } endpoint;
        const auto run = [&](runner::RunObservers& observers, launch::RunLent& lent) {
            lent.control_endpoint = &endpoint;
            return launch::run_file(asked, observers, lent);
        };
        const auto report = run_with_driver(false, /*control_server=*/true, run, [&](DriverContext& dctx) {
            const auto h = dctx.hub_latch.wait();
            require(endpoint.ops != nullptr, "missing peer control endpoint");
            eventually([&] { return try_int_value(*h, "B", "step_count").value_or(0) >= 3; }, "vehicle steps");
            const auto b = connected_peer_of(*h, "B");
            const long pid = read_pid_file(sub / "B.pid");
            launch::detail::IndividualStartRequest req;
            req.current_run_id = req.expected_run_id = "run-1";
            req.run_config = &fixed;
            req.run_participant_base = sub;
            req.occupants = occ;
            req.unregistered_peer_path = launch::detail::canonical_inputs_path(fs::canonical(path));
            req.expected_peer_resolved_path = req.unregistered_peer_path;
            req.expected_peer_sha256 = launch::detail::sha256_hex(yaml);
            req.explicit_assignments = {{"Port", "CAN0"}};
            req.describe_timeout = scaled_timeout(15s);
            auto prepare = [&] {
                auto prep = launch::detail::prepare_mid_run_individual_start(req);
                require(prep.ready(), "diagnostic preparation failed: " + format_findings(prep.findings));
                return make_runner_start_req(std::move(*prep.prepared), fixed, sub, occ);
            };
            auto refused = prepare();
            refused.before_spawn = [] { return runner::PeerStartRevalidation{.ok = false}; };
            const auto denied = sync_peer_start(dctx.controls, std::move(refused));
            require(denied.decision && denied.decision->rejection == runner::PeerStartRejection::RevalidationFailed,
                    "failed revalidation should leave no slot");
            launch::PeerControlStartRequest start{"Diag", {}};
            start.approved_definition = launch::PeerControlStartRequest::ApprovedDefinition{
                req.unregistered_peer_path, *req.expected_peer_sha256, req.explicit_assignments, true};
            const auto submit = [&] {
                return endpoint.ops->start_peer(start, {.deadline = std::chrono::steady_clock::now() + scaled_timeout(30s)});
            };
            const auto attach = [&](std::int64_t query_id) {
                const auto heard = int_value_of(*h, "B", "heard_frames");
                start.initial_inputs = {control::Write{"query_id", query_id}};
                launch::PeerPreparation choices;
                auto& approved = *start.approved_definition;
                const auto prepared = endpoint.ops->prepare_peer(
                    approved.resolved_path, approved.sha256, !first_steps.empty(),
                    {.deadline = std::chrono::steady_clock::now() + scaled_timeout(30s)}, choices);
                require(prepared.status == launch::PeerControlStatus::Ok && prepared.peer == "Diag" &&
                            choices.ports.size() == 1 && choices.ports.front().executable_port == "Port" &&
                            choices.ports.front().candidate_buses == std::vector<std::string>{"CAN0"},
                        "diagnostic discovery must include the forced bus: " + prepared.message);
                approved.selection_id = choices.selection_id;
                const auto join_result = submit();
                require(join_result.status == launch::PeerControlStatus::Ok, "failed to attach diagnostic: " + join_result.message);
                eventually([&] {
                    return try_int_value(*h, "Diag", "heard_frames").value_or(0) >= 2 &&
                           int_value_of(*h, "B", "heard_frames") > heard;
                }, "bidirectional traffic on selected CAN");
                eventually([&] {
                    return int_value_of(*h, "B", "received_query") == query_id &&
                           (int_value_of(*h, "Diag", "fault_count") >= 0 || int_value_of(*h, "Diag", "timed_out") == 1);
                }, "delivery of query and terminal diagnostic outcome");
                require(int_value_of(*h, "B", "queries") == query_id, "missing or duplicate diagnostic request");
                const auto peer = connected_peer_of(*h, "Diag");
                require(join_result.peer == peer.participant && join_result.connection_id == peer.connection_id &&
                            join_result.incarnation == peer.incarnation, "peer control returned a different diagnostic");
                require(peer.generation == first_steps.size() + 1 && peer.first_step && *peer.first_step > SimTime{} &&
                            peer.first_step_origin == control::FirstStepOrigin::Unknown,
                        "missing diagnostic late-join generation or observed first step");
                first_steps.push_back(*peer.first_step);
                return peer;
            };
            const auto stop = [&](const control::PeerInfo& peer) {
                const auto stop_result = sync_peer_stop(dctx.controls, "Diag", peer.connection_id, peer.incarnation);
                require(stop_result.outcome && stop_result.outcome->completion == runner::PeerStopCompletion::Stopped,
                        "failed to stop diagnostic");
                require(peer_healthy(*h, b, pid) && !dctx.controls.state().paused, "vehicle interrupted");
            };
            const auto first = attach(1);
            require(int_value_of(*h, "Diag", "fault_count") == 0 && int_value_of(*h, "Diag", "timed_out") == 0,
                    "matching response must explicitly report zero faults");
            if (fail_after_join)
            {
                write_file_atomic(crash, "crash\n");
                eventually([&] {
                    const auto info = find_peer_info(*h, "Diag");
                    return !info || !info->connected;
                }, "diagnostic exited after joining");
                return;
            }
            stop(first);
            write_file_atomic(path, yaml + "# changed\n");
            req.expected_peer_sha256 = launch::detail::sha256_hex(yaml + "# changed\n");
            const auto changed = sync_peer_start(dctx.controls, prepare());
            require(changed.decision && changed.decision->rejection == runner::PeerStartRejection::RevalidationFailed,
                    "stale preparation must not replace an accepted definition");
            require(submit().reason == "selection-stale", "consumed selection must not restart a diagnostic");
            start.approved_definition->selection_id.clear();
            start.approved_definition->sha256 = *req.expected_peer_sha256;
            require(submit().reason == "peer-version-mismatch", "replacement definition must be refused");
            start.approved_definition->sha256 = launch::detail::sha256_hex(yaml);
            // The approved origin remains usable even though the file changed after acceptance.
            const auto second = attach(2);
            require(int_value_of(*h, "Diag", "stale_replies") == 1 && int_value_of(*h, "Diag", "timed_out") == 1 &&
                        int_value_of(*h, "Diag", "fault_count") == -1,
                    "an unanswered query with only the previous reply must leave the fault count unknown");
            require(second.incarnation != first.incarnation && second.connection_id > first.connection_id,
                    "diagnostic restart must create a new instance");
            const auto stale = sync_peer_stop(dctx.controls, "Diag", first.connection_id, first.incarnation);
            require(stale.decision && stale.decision->rejection == runner::PeerStopRejection::ConnectionMismatch,
                    "stale stop targeted the replacement diagnostic");
            stop(second);
            dctx.stop();
        });
        if (fail_after_join)
        {
            require(!report.ok() && report.run && report.run->end.failed_participant == "Diag",
                    "an unexpected exit must be attributed to the added diagnostic");
            require(confirmations(report, "Diag") == std::vector<std::string>{started, "Runner: ECU failure confirmed"},
                    "the added diagnostic's failure must reach the recording");
            continue;
        }
        require(report.ok(), "attach diagnostic run failed: " + report.message());
        require(report.run && report.run->participants.size() == 2 && fixed.participants.size() == 1,
                "retries must reuse one runtime slot without changing the vehicle");
        const auto& diag = report.run->participants.back();
        require(diag.name == "Diag" && diag.required && !diag.log.empty(), "missing diagnostic result or log");
        require(diag.observed_samples > 0 && report.run->scenario.timeline_record, "diagnostic samples missing");
        const auto& record = *report.run->scenario.timeline_record;
        require(record.series().size() == 1 && record.series().front().gaps.empty() &&
                    record.series().front().first_sample &&
                    record.series().front().first_sample < first_steps.front() &&
                    record.series().front().last_sample > first_steps.back(),
                "vehicle recording did not span both diagnostic generations");
        std::vector<std::uint64_t> generations;
        for (const auto& peer : record.peer_generations())
        {
            if (peer.participant == "Diag")
            {
                require(generations.size() < first_steps.size() && peer.first_step == first_steps[generations.size()] &&
                            peer.first_step_origin == "unknown",
                        "diagnostic generation differs from the observed first step");
                generations.push_back(peer.generation);
            }
        }
        require(generations == std::vector<std::uint64_t>{1, 2}, "diagnostic generations lost or mixed");
    }

    // (a) Defined standby (enabled: false) ECU mid-run late-join.
    {
        const TempDir sub_dir(dir, "standby_late_join");
        const fs::path& sub = sub_dir.path;
        InvocationTracker tracker(sub / "invocations");
        tracker.enable_in(sub);

        write_file_atomic(sub / "B.behaviour", "pid\ntalk CAN0\nhear-count CAN0\nstep-variables\n");
        write_file_atomic(sub / "Standby.behaviour", "pid\ntalk CAN0\nhear-count CAN0\nstep-variables\n");
        write_sim_yaml(sub, ecu, {{"B"}, {"Standby", /*enabled=*/false}}, {"CAN0"});
        const CheckedOccupants checked = check_sim_occupants(sub);
        const config::SimulationConfig& fixed_cfg = checked.config;

        run_file_with_driver(sim_of(sub), "standby", [&](DriverContext& dctx) {
            const std::shared_ptr<control::Hub> h = dctx.hub_latch.wait();
            eventually([&] { return try_int_value(*h, "B", "step_count").value_or(0) >= 5; },
                       "standby: B initial steps");
            require(tracker.count("Standby", "spawn") == 0,
                    "standby ECU must have 0 spawns before mid-run start request");

            const auto occ_b = occupants_of(fixed_cfg, checked.results, {"B"});
            start_registered_peer(dctx.controls, fixed_cfg, sub, "Standby", occ_b, "standby");
            require(tracker.count("Standby", "spawn") == 1, "standby ECU must be spawned exactly once");

            eventually(
                [&] {
                    const auto ss = try_int_value(*h, "Standby", "step_count");
                    const auto hs = try_int_value(*h, "Standby", "heard_frames");
                    const auto hb = try_int_value(*h, "B", "heard_frames");
                    return ss && *ss >= 3 && hs && *hs >= 2 && hb && *hb >= 2;
                },
                "standby ECU exchanges CAN with B");
            const control::PeerInfo standby_info = connected_peer_of(*h, "Standby");
            require(standby_info.first_step.has_value() && *standby_info.first_step > SimTime{},
                    "standby ECU must observe non-zero first_step");
            require(int_value_of(*h, "Standby", "first_step_ms") > 0, "Standby first_step_ms must be > 0");

            dctx.stop();
        });
    }

    // (b) run_initial_individual_peer(A) with vehicle config [A, B]:
    //     - Undefined initial target rejects before startup with 0 spawns and 0 probes of A/B.
    //     - Initial A starts with 0 probes and 0 spawns of standby B.
    //     - Duplicate start of active A rejects with AlreadyActive; undefined alias C rejects
    //       with UnknownParticipant (0 spawns, A unaffected).
    //     - Mid-run start of fixed_config-defined B succeeds with 1-shot initial input, non-zero
    //       real first step, and bidirectional CAN while A continues uninterrupted.
    //     - Duplicate start of active B rejects with AlreadyActive; stale stop of B rejects with
    //       ConnectionMismatch; live stop of B succeeds; stale stop after reap rejects; same-name
    //       restart of B succeeds with new PID/connection_id/incarnation and non-zero first step.
    //     - Stopping B and A triggers 0-ECU pause -> same-name restart A succeeds & steps cleanly.
    {
        const TempDir sub_dir(dir, "initial_individual_fixed_config");
        const fs::path& sub = sub_dir.path;
        InvocationTracker tracker(sub / "invocations");
        tracker.enable_in(sub);

        const fs::path b_u_marker = sub / "B_u.marker";
        write_file_atomic(sub / "A.behaviour", "pid\ntalk CAN0\nhear-count CAN0\nstep-variables\nrange-variables\n");
        write_file_atomic(sub / "B.behaviour",
                          "pid\ntalk CAN0\nhear-count CAN0\nstep-variables\nrange-variables\n"
                          "u-setter-marker " +
                              process::shown_path(b_u_marker) + "\n");
        write_sim_yaml(sub, ecu, {{"A"}, {"B"}}, {"CAN0"});

        // Unregistered/undefined initial target must fail preparation with 0 probes/spawns of A/B.
        {
            launch::detail::IndividualStartRequest bad_init;
            bad_init.current_manager_id = "mgr-1";
            bad_init.expected_manager_id = "mgr-1";
            bad_init.vehicle_config_path = process::shown_path(sub / "sim.yaml");
            bad_init.registered_name = "NoSuchEcu";
            bad_init.describe_timeout = scaled_timeout(15s);
            const auto bad_prep = launch::detail::prepare_individual_start(bad_init);
            require(!bad_prep.ready(), "undefined initial target NoSuchEcu must be rejected");
            require(tracker.count("A", "describe") == 0 && tracker.count("A", "spawn") == 0 &&
                        tracker.count("B", "describe") == 0 && tracker.count("B", "spawn") == 0,
                    "undefined initial target must trigger 0 probes and 0 spawns");
        }

        launch::detail::IndividualStartRequest init_req;
        init_req.current_manager_id = "mgr-1";
        init_req.expected_manager_id = "mgr-1";
        init_req.vehicle_config_path = process::shown_path(sub / "sim.yaml");
        init_req.registered_name = "A";
        init_req.describe_timeout = scaled_timeout(15s);

        launch::RunRequest run_req;
        run_req.intent.record_events = true;
        run_req.host.timeline = process::utf8_from_path(sub / "initial.timeline.json");
        run_req.intent.start_paused = false;
        run_req.host.log_dir = process::shown_path(sub / "logs");

        std::mutex fixed_mu;
        std::optional<config::SimulationConfig> fixed_cfg;
        std::map<std::string, config::ParticipantResult> init_results;
        fs::path fixed_base;
        launch::detail::IndividualInitialRunOptions init_opts;
        init_opts.before_revalidate = [&](const launch::detail::PreparedIndividualPeer& p) {
            const std::lock_guard lock(fixed_mu);
            fixed_cfg = p.run_fixed_config;
            init_results[p.effective_participant.name] = p.result;
            fixed_base = p.run_participant_base;
        };

        const auto init_res = run_with_driver(
            /*start_paused=*/false, /*control_server=*/false,
            [&](runner::RunObservers& obs, launch::RunLent& lent) {
                return launch::detail::run_initial_individual_peer(init_req, run_req, obs, lent, {}, init_opts);
            },
            [&](DriverContext& dctx) {
                const std::shared_ptr<control::Hub> h = dctx.hub_latch.wait();
                eventually([&] { return try_int_value(*h, "A", "step_count").value_or(0) >= 3; },
                           "initial individual A stepping");
                require(tracker.count("B", "describe") == 0 && tracker.count("B", "spawn") == 0,
                        "standby B must have 0 probes and 0 spawns during initial A run");

                config::SimulationConfig cfg_copy;
                std::map<std::string, config::ParticipantResult> res_copy;
                fs::path base_copy;
                {
                    const std::lock_guard lock(fixed_mu);
                    require(fixed_cfg.has_value(), "run_fixed_config missing");
                    cfg_copy = *fixed_cfg;
                    res_copy = init_results;
                    base_copy = fixed_base;
                }

                const control::PeerInfo old_a = connected_peer_of(*h, "A");
                const long old_a_pid = read_pid_file(sub / "A.pid");
                require(old_a.first_step == std::optional<SimTime>(SimTime{}),
                        "initial individual A must have first_step == 0");

                // Duplicate start of already-active A rejects with AlreadyActive (0 extra spawns).
                {
                    const std::size_t a_spawns_before = tracker.count("A", "spawn");
                    runner::PeerStartRequest dup_a;
                    dup_a.participant = "A";
                    const SyncPeerStartResult r_dup_a = sync_peer_start(dctx.controls, std::move(dup_a));
                    require(r_dup_a.intake.accepted_for_watch, "duplicate A should reach watch arbitration");
                    require(r_dup_a.decision && !r_dup_a.decision->accepted &&
                                r_dup_a.decision->rejection == runner::PeerStartRejection::AlreadyActive,
                            "duplicate start of active A must reject with AlreadyActive");
                    require(tracker.count("A", "spawn") == a_spawns_before,
                            "duplicate start of A must trigger 0 extra spawns");
                }

                // Undefined alias C rejects with UnknownParticipant (0 spawns, A unaffected).
                {
                    const std::int64_t a_steps_before_c = int_value_of(*h, "A", "step_count");
                    runner::PeerStartRequest req_c;
                    req_c.participant = "C";
                    const SyncPeerStartResult start_c = sync_peer_start(dctx.controls, std::move(req_c));
                    require(start_c.intake.accepted_for_watch, "undefined C should reach watch arbitration");
                    require(start_c.decision && !start_c.decision->accepted &&
                                start_c.decision->rejection == runner::PeerStartRejection::UnknownParticipant,
                            "undefined alias C must reject with UnknownParticipant");
                    require(start_c.outcome && start_c.outcome->completion == runner::PeerStartCompletion::Rejected,
                            "undefined alias C outcome must be Rejected");
                    eventually([&] { return try_int_value(*h, "A", "step_count").value_or(0) >= a_steps_before_c + 2; },
                               "A continues unaffected after undefined C rejection");
                }

                // Mid-run start of fixed_config-defined standby B with 1-shot initial input u=77.
                const std::int64_t a_steps_before_b = int_value_of(*h, "A", "step_count");
                const auto occ_a = occupants_of(cfg_copy, res_copy, {"A"});
                start_registered_peer(dctx.controls, cfg_copy, base_copy, "B", occ_a, "mid-run defined B",
                                      {control::Write{"u", std::int64_t{77}}}, &res_copy);
                require(tracker.count("B", "describe") == 1 && tracker.count("B", "spawn") == 1,
                        "defined standby B must be probed once and spawned once on mid-run start");

                eventually(
                    [&] {
                        const auto sa = try_int_value(*h, "A", "step_count");
                        const auto sb = try_int_value(*h, "B", "step_count");
                        const auto ub = try_int_value(*h, "B", "u");
                        const auto uwb = try_int_value(*h, "B", "u_writes");
                        const auto ha = try_int_value(*h, "A", "heard_frames");
                        const auto hb = try_int_value(*h, "B", "heard_frames");
                        return sa && *sa >= a_steps_before_b + 3 && sb && *sb >= 3 && ub && *ub == 77 && uwb &&
                               *uwb == 1 && ha && *ha >= 2 && hb && *hb >= 2;
                    },
                    "A continues uninterrupted while mid-run B applies 1-shot initial input and exchanges CAN");
                require(read_file_text(b_u_marker) == "1\n",
                        "mid-run B u-setter-marker expected exactly 1 initial write");
                {
                    const control::PeerInfo a_now = connected_peer_of(*h, "A");
                    require(a_now.connection_id == old_a.connection_id && a_now.incarnation == old_a.incarnation,
                            "A connection must remain unchanged after mid-run B start");
                }
                const control::PeerInfo b_first = connected_peer_of(*h, "B");
                const long b_first_pid = read_pid_file(sub / "B.pid");
                require(b_first.first_step.has_value() && *b_first.first_step > SimTime{},
                        "mid-run B must observe non-zero real first_step");
                require(int_value_of(*h, "B", "first_step_ms") > 0, "mid-run B first_step_ms must be > 0");
                const std::uint64_t b_gen1 = peer_generation_of(*h, "B", b_first.connection_id, b_first.incarnation);
                require(b_gen1 == 1, "first mid-run B incarnation generation must be 1");

                // Duplicate start of active B rejects with AlreadyActive (0 extra spawns).
                {
                    runner::PeerStartRequest dup_b;
                    dup_b.participant = "B";
                    const SyncPeerStartResult r_dup_b = sync_peer_start(dctx.controls, std::move(dup_b));
                    require(r_dup_b.decision && !r_dup_b.decision->accepted &&
                                r_dup_b.decision->rejection == runner::PeerStartRejection::AlreadyActive,
                            "duplicate start of active B must reject with AlreadyActive");
                    require(tracker.count("B", "spawn") == 1, "duplicate start of B must trigger 0 extra spawns");
                }

                // Stale/wrong target stop of B rejects with ConnectionMismatch.
                {
                    const SyncPeerStopResult bad_stop =
                        sync_peer_stop(dctx.controls, "B", b_first.connection_id + 999, b_first.incarnation);
                    require(bad_stop.decision && !bad_stop.decision->accepted &&
                                bad_stop.decision->rejection == runner::PeerStopRejection::ConnectionMismatch,
                            "wrong connection_id stop of B must reject with ConnectionMismatch");
                    const SyncPeerStopResult bad_inc_stop =
                        sync_peer_stop(dctx.controls, "B", b_first.connection_id, "wrong-incarnation");
                    require(bad_inc_stop.decision && !bad_inc_stop.decision->accepted &&
                                bad_inc_stop.decision->rejection == runner::PeerStopRejection::ConnectionMismatch,
                            "wrong incarnation stop of B must reject with ConnectionMismatch");
                }

                // Individual stop of B -> OS reap, A continues, stale stop of stopped B rejected.
                const std::int64_t a_steps_after_b = int_value_of(*h, "A", "step_count");
                const SyncPeerStopResult stop_b =
                    sync_peer_stop(dctx.controls, "B", b_first.connection_id, b_first.incarnation);
                require(stop_b.outcome && stop_b.outcome->completion == runner::PeerStopCompletion::Stopped,
                        "individual stop of mid-run B failed");
                eventually([&] { return !process_alive(b_first_pid); }, "OS reap of B");
                eventually([&] { return try_int_value(*h, "A", "step_count").value_or(0) >= a_steps_after_b + 3; },
                           "A continues after individual stop of B");
                {
                    const SyncPeerStopResult stale_stop_b =
                        sync_peer_stop(dctx.controls, "B", b_first.connection_id, b_first.incarnation);
                    require(stale_stop_b.decision && !stale_stop_b.decision->accepted &&
                                stale_stop_b.decision->rejection == runner::PeerStopRejection::UnknownParticipant,
                            "stale stop of already-stopped B must be rejected");
                }
                fs::remove(sub / "B.pid", ec);
                fs::remove(b_u_marker, ec);

                // Same-name restart of B -> new PID/connection_id/incarnation, incremented generation, non-zero first step.
                start_registered_peer(dctx.controls, cfg_copy, base_copy, "B", occ_a, "same-name restart B",
                                      {control::Write{"u", std::int64_t{88}}});
                const control::PeerInfo b_second = connected_peer_of(*h, "B");
                const long b_second_pid = read_pid_file(sub / "B.pid");
                require(b_second.connection_id > b_first.connection_id && b_second.incarnation != b_first.incarnation,
                        "restarted B must have new connection_id and incarnation");
                require(b_second_pid != b_first_pid, "restarted B must have a new PID");
                require(peer_generation_of(*h, "B", b_second.connection_id, b_second.incarnation) == b_gen1 + 1,
                        "restarted B incarnation generation must increment");
                eventually(
                    [&] {
                        const auto sb = try_int_value(*h, "B", "step_count");
                        const auto ub = try_int_value(*h, "B", "u");
                        const auto uwb = try_int_value(*h, "B", "u_writes");
                        return sb && *sb >= 2 && ub && *ub == 88 && uwb && *uwb == 1;
                    },
                    "restarted B steps cleanly with fresh 1-shot initial input");
                require(connected_peer_of(*h, "B").first_step.has_value() &&
                            *connected_peer_of(*h, "B").first_step > SimTime{},
                        "restarted B must observe non-zero real first_step");

                // Stop B and A -> 0-ECU pause -> same-name restart A -> resume -> steps cleanly.
                const SyncPeerStopResult stop_b2 =
                    sync_peer_stop(dctx.controls, "B", b_second.connection_id, b_second.incarnation);
                require(stop_b2.outcome && stop_b2.outcome->completion == runner::PeerStopCompletion::Stopped,
                        "second individual stop of B failed");
                eventually([&] { return !process_alive(b_second_pid); }, "OS reap of restarted B");

                const SyncPeerStopResult stop_a =
                    sync_peer_stop(dctx.controls, "A", old_a.connection_id, old_a.incarnation);
                require(stop_a.outcome && stop_a.outcome->completion == runner::PeerStopCompletion::Stopped,
                        "individual stop of A failed");
                eventually([&] { return !process_alive(old_a_pid); }, "OS reap of A");
                eventually([&] { return dctx.controls.state().paused; }, "0-ECU pause after stopping B and A");
                fs::remove(sub / "A.pid", ec);

                start_registered_peer(dctx.controls, cfg_copy, base_copy, "A", {}, "same-name restart A");
                const control::PeerInfo new_a = connected_peer_of(*h, "A");
                require(new_a.connection_id > old_a.connection_id && new_a.incarnation != old_a.incarnation,
                        "restarted A must have new connection_id and incarnation");

                apply_time_cmd(dctx.controls, runner::Command::make("resume"), "resume after A restart");
                eventually([&] { return try_int_value(*h, "A", "step_count").value_or(0) >= 3; },
                           "restarted A steps cleanly");
                require(read_pid_file(sub / "A.pid") != old_a_pid, "restarted A must have a new PID");

                dctx.stop();
            });
        require(init_res.report.ok(), "initial individual A run failed: " + init_res.report.message());
        require(confirmations(init_res.report, "A") == std::vector<std::string>{started, stopped, started},
                "initial individual A, stop and restart");
        require(confirmations(init_res.report, "B") == std::vector<std::string>{started, stopped, started, stopped},
                "only confirmed B operations should be recorded");
    }

    // (d) Bidirectional mutual exclusion between dynamic scenarios and individual peer start/stop
    //     (using deterministic virtual-time pause + promise gate; global Stop always allowed).
    {
        const TempDir sub_dir(dir, "dynamic_scenario_peer_op_exclusion");
        const fs::path& sub = sub_dir.path;
        InvocationTracker tracker(sub / "invocations");
        tracker.enable_in(sub);

        write_file_atomic(sub / "A.behaviour", "pid\ntalk CAN0\nstep-variables\nrange-variables\n");
        write_file_atomic(sub / "B.behaviour", "pid\ntalk CAN0\nstep-variables\nrange-variables\n");
        write_sim_yaml(sub, ecu, {{"A"}, {"B", /*enabled=*/false}}, {"CAN0"});
        const CheckedOccupants checked = check_sim_occupants(sub);
        const config::SimulationConfig& fixed_cfg = checked.config;

        launch::RunRequest asked = sim_of(sub, /*start_paused=*/false);
        asked.intent.allow_scenarios = true;

        const launch::RunReport report = run_file_with_driver(
            asked, "dynamic scenario exclusion",
            [&](DriverContext& dctx) {
                const std::shared_ptr<control::Hub> h = dctx.hub_latch.wait();
                eventually([&] { return try_int_value(*h, "A", "step_count").value_or(0) >= 2; },
                           "dynamic exclusion: A initial steps");
                const control::PeerInfo a_info = connected_peer_of(*h, "A");

                // Pause deterministically so the dynamic scenario stays active while we test refusals.
                apply_time_cmd(dctx.controls, runner::Command::make("pause"), "dynamic exclusion: pause");
                eventually([&] { return dctx.controls.time().wait_paused(200ms).has_value(); },
                           "dynamic exclusion: wait paused");

                runner::DynamicScenarioRequest dyn;
                dyn.command_id = 1;
                dyn.yaml = "vehicle_sil_scenario: 2\n"
                           "steps:\n"
                           "  - set: { A.u: 9 }\n"
                           "  - at_ms: 20\n"
                           "    expect: { A.u: 9 }\n";
                const runner::Command dyn1 = dctx.controls.submit_dynamic_scenario(dyn, "api");
                require(dyn1.accepted, "dynamic scenario #1 refused: " + dyn1.reason + " " + dyn1.message);
                require(dctx.controls.state().scenario, "dynamic scenario #1 must mark state.scenario=true");

                // While dynamic scenario is active: both individual stop and start reject with ScenarioRunning.
                {
                    const SyncPeerStopResult stop_a =
                        sync_peer_stop(dctx.controls, "A", a_info.connection_id, a_info.incarnation);
                    require(!stop_a.intake.accepted_for_watch &&
                                stop_a.intake.rejection == runner::PeerStopRejection::ScenarioRunning,
                            "individual stop during dynamic scenario must reject with ScenarioRunning");

                    runner::PeerStartRequest start_b;
                    start_b.participant = "B";
                    const SyncPeerStartResult start_res = sync_peer_start(dctx.controls, std::move(start_b));
                    require(!start_res.intake.accepted_for_watch &&
                                start_res.intake.rejection == runner::PeerStartRejection::ScenarioRunning,
                            "individual start during dynamic scenario must reject with ScenarioRunning");
                    require(tracker.count("B", "spawn") == 0,
                            "rejected start during dynamic scenario must spawn 0 processes");
                }

                // Step past dynamic scenario completion and confirm individual peer start recovers.
                apply_time_cmd(dctx.controls, runner::Command::make("resume"), "dynamic exclusion: resume #1");
                eventually([&] { return !dctx.controls.state().scenario; },
                           "dynamic scenario #1 finishes and unlocks peer ops");

                // Hold a mid-run start of B inside before_spawn via promise gate so submit_dynamic_scenario()
                // is deterministically exercised while peer_op_busy_ == true.
                const auto occ_a = occupants_of(fixed_cfg, checked.results, {"A"});
                auto prep_b = prepare_registered_mid_run(fixed_cfg, sub, "B", occ_a);
                require(prep_b.ready() && prep_b.prepared.has_value(), "dynamic exclusion: prepare B failed");

                auto entered_p = std::make_shared<std::promise<void>>();
                auto entered_f = entered_p->get_future();
                auto release_p = std::make_shared<std::promise<void>>();
                auto release_f = release_p->get_future().share();
                auto dec_p = std::make_shared<std::promise<runner::PeerStartDecision>>();
                auto done_p = std::make_shared<std::promise<runner::PeerStartOutcome>>();
                auto dec_f = dec_p->get_future();
                auto done_f = done_p->get_future();

                runner::PeerStartRequest gated_b =
                    make_runner_start_req(std::move(*prep_b.prepared), fixed_cfg, sub, occ_a);
                auto orig_before = std::move(gated_b.before_spawn);
                gated_b.before_spawn = [orig_before = std::move(orig_before), entered_p,
                                        release_f]() -> runner::PeerStartRevalidation {
                    entered_p->set_value();
                    release_f.wait();
                    return orig_before ? orig_before() : runner::PeerStartRevalidation{.ok = true};
                };
                gated_b.on_decision = [dec_p](const runner::PeerStartDecision& d) { dec_p->set_value(d); };
                gated_b.on_complete = [done_p](const runner::PeerStartOutcome& o) { done_p->set_value(o); };

                const runner::PeerStartIntake gated_in = dctx.controls.request_peer_start(std::move(gated_b));
                require(gated_in.accepted_for_watch, "gated start B must be accepted after dynamic scenario ends");
                require(entered_f.wait_for(scaled_timeout(15s)) == std::future_status::ready,
                        "gated start B did not reach before_spawn");

                // While peer op is in progress: submit_dynamic_scenario must be refused with kScenarioBusy.
                dyn.command_id = 2;
                const runner::Command busy_dyn = dctx.controls.submit_dynamic_scenario(dyn, "api");
                require(!busy_dyn.accepted && busy_dyn.reason == runner::reason::kScenarioBusy,
                        "submit_dynamic_scenario during peer start must fail with scenario-busy, got: " +
                            busy_dyn.reason);

                release_p->set_value();
                require(dec_f.wait_for(scaled_timeout(15s)) == std::future_status::ready && dec_f.get().accepted,
                        "gated start B decision failed");
                require(done_f.wait_for(scaled_timeout(30s)) == std::future_status::ready &&
                            done_f.get().completion == runner::PeerStartCompletion::Started,
                        "gated start B did not complete as Started");

                // After peer start finishes: next dynamic scenario is accepted again, and global Stop
                // remains allowed while that dynamic scenario is running.
                apply_time_cmd(dctx.controls, runner::Command::make("pause"), "dynamic exclusion: pause #2");
                std::optional<SimTime> paused_at;
                eventually(
                    [&] {
                        paused_at = dctx.controls.time().wait_paused(200ms);
                        return paused_at.has_value();
                    },
                    "dynamic exclusion: wait paused #2");
                require(paused_at->time_since_epoch() % 10ms == 0ms,
                        "dynamic exclusion: pause #2 must land on 10ms controller step boundary");
                const auto snap_before = h->latest("A");
                require(snap_before != nullptr && *paused_at >= SimTime{} + 10ms &&
                            snap_before->time >= *paused_at - 10ms && snap_before->time <= *paused_at,
                        "dynamic exclusion: pre-dyn2 A snapshot must be in [paused_at - 10ms, paused_at]");
                const std::optional<std::int64_t> u_before = int_from_snapshot(a_info, *snap_before, "u");
                const std::optional<std::int64_t> u_writes_before = int_from_snapshot(a_info, *snap_before, "u_writes");
                require(u_before == std::optional<std::int64_t>(9) && u_writes_before.has_value(),
                        "dynamic exclusion: expected A.u=9 before dynamic scenario #2");

                runner::DynamicScenarioRequest dyn2_req;
                dyn2_req.command_id = 3;
                dyn2_req.yaml = "vehicle_sil_scenario: 2\n"
                                "steps:\n"
                                "  - set: { A.u: 17 }\n"
                                "  - at_ms: 100\n"
                                "    expect: { A.u: 17 }\n";
                const runner::Command dyn2 = dctx.controls.submit_dynamic_scenario(dyn2_req, "api");
                require(dyn2.accepted, "dynamic scenario #2 after peer op refused: " + dyn2.reason + " " + dyn2.message);
                require(dctx.controls.state().scenario, "dynamic scenario #2 must be running before global stop");

                // Advance virtual time across origin (paused_at + 10ms) and step-0 write judgement
                // (paused_at + 20ms), stopping in a settled pause strictly before step 1's expect
                // at origin + 100ms (paused_at + 110ms), then read back A.u=17 before global Stop.
                const std::int64_t paused_ms =
                    std::chrono::duration_cast<std::chrono::milliseconds>(paused_at->time_since_epoch()).count();
                const std::int64_t applied_pause_ms = paused_ms + 20;
                step_and_wait_paused(dctx.controls, 20, applied_pause_ms,
                                     "dynamic exclusion: advance dyn2 past initial write application");
                const auto snap_after = h->latest("A");
                require(snap_after != nullptr && snap_after->time >= *paused_at + 10ms &&
                            snap_after->time <= *paused_at + 20ms,
                        "dynamic scenario #2 applied snapshot must be in [origin, paused_before_stop]");
                const std::optional<std::int64_t> u_after = int_from_snapshot(a_info, *snap_after, "u");
                const std::optional<std::int64_t> u_writes_after = int_from_snapshot(a_info, *snap_after, "u_writes");
                require(u_after == std::optional<std::int64_t>(17) &&
                            u_writes_after == std::optional<std::int64_t>(*u_writes_before + 1),
                        "dynamic scenario #2 unique write (A.u=17) must be applied once before global stop");
                const std::optional<SimTime> paused_before_stop = dctx.controls.time().wait_paused(0ms);
                require(paused_before_stop.has_value() && *paused_before_stop == *paused_at + 20ms &&
                            *paused_before_stop < *paused_at + 110ms,
                        "simulation must remain paused before dynamic scenario #2 expect time");
                require(dctx.controls.state().scenario,
                        "dynamic scenario #2 must still be running after its initial write is applied");

                dctx.stop();
            },
            /*expect_ok=*/false);
        require(report.run.has_value() && !report.run->end.interrupted_by.empty(),
                "global stop during dynamic scenario must interrupt the run cleanly: " + report.message());
        require(report.result() == launch::RunResult::Incomplete,
                "stopping during an active dynamic scenario must end Incomplete, got: " + report.message());
        require(report.run->scenario.dynamic_results.size() == 2 &&
                    report.run->scenario.dynamic_results[0].result.status == scenario::ScenarioStatus::Passed &&
                    report.run->scenario.dynamic_results[1].result.status == scenario::ScenarioStatus::Incomplete,
                "dynamic scenario #1 must be Passed and #2 must be Incomplete: " + report.message());
    }

    // (c) Unregistered initial individual Diag -> stop Diag -> same-name restart Diag -> steps cleanly.
    {
        const TempDir sub_dir(dir, "initial_unregistered_diag");
        const fs::path& sub = sub_dir.path;

        write_file_atomic(sub / "Diag.behaviour", "pid\ntalk CAN0\nstep-variables\n");
        const fs::path diag_yaml = sub / "diag.yaml";
        write_file_atomic(diag_yaml,
                          "vehicle_sil_peer: 1\n"
                          "name: Diag\n"
                          "command: [" +
                              yaml_quote(process::shown_path(ecu)) + "]\n");

        launch::detail::IndividualStartRequest init_req;
        init_req.current_manager_id = "mgr-1";
        init_req.expected_manager_id = "mgr-1";
        init_req.unregistered_peer_path = process::shown_path(diag_yaml);
        init_req.describe_timeout = scaled_timeout(15s);

        launch::RunRequest run_req;
        run_req.intent.start_paused = false;
        run_req.host.log_dir = process::shown_path(sub / "logs");

        std::mutex orig_mu;
        std::optional<config::SimulationConfig> fixed_cfg;
        std::optional<config::detail::UnregisteredPeerOrigin> origin;
        fs::path fixed_base;
        std::vector<config::detail::BusAssignment> resolved_assignments;
        launch::detail::IndividualInitialRunOptions init_opts;
        init_opts.before_revalidate = [&](const launch::detail::PreparedIndividualPeer& p) {
            const std::lock_guard lock(orig_mu);
            fixed_cfg = p.run_fixed_config;
            origin = p.unregistered_origin;
            fixed_base = p.run_participant_base;
            resolved_assignments = p.resolved_assignments;
        };

        const auto init_res = run_with_driver(
            /*start_paused=*/false, /*control_server=*/false,
            [&](runner::RunObservers& obs, launch::RunLent& lent) {
                return launch::detail::run_initial_individual_peer(init_req, run_req, obs, lent, {}, init_opts);
            },
            [&](DriverContext& dctx) {
                const std::shared_ptr<control::Hub> h = dctx.hub_latch.wait();
                eventually([&] { return try_int_value(*h, "Diag", "step_count").value_or(0) >= 3; },
                           "unregistered Diag initial steps");

                const control::PeerInfo old_diag = connected_peer_of(*h, "Diag");
                const long old_diag_pid = read_pid_file(sub / "Diag.pid");

                const SyncPeerStopResult stop_diag =
                    sync_peer_stop(dctx.controls, "Diag", old_diag.connection_id, old_diag.incarnation);
                require(stop_diag.outcome && stop_diag.outcome->completion == runner::PeerStopCompletion::Stopped,
                        "individual stop of Diag failed");
                eventually([&] { return !process_alive(old_diag_pid); }, "OS reap of Diag");
                eventually([&] { return dctx.controls.state().paused; }, "0-ECU pause after stopping Diag");
                fs::remove(sub / "Diag.pid", ec);

                config::SimulationConfig cfg_copy;
                std::vector<config::detail::UnregisteredPeerOrigin> hist;
                fs::path base_copy;
                std::vector<config::detail::BusAssignment> assigns;
                {
                    const std::lock_guard lock(orig_mu);
                    require(fixed_cfg.has_value() && origin.has_value(), "Diag fixed config/origin missing");
                    cfg_copy = *fixed_cfg;
                    hist.push_back(*origin);
                    base_copy = fixed_base;
                    assigns = resolved_assignments;
                }

                launch::detail::IndividualStartRequest restart_prep_req;
                restart_prep_req.current_manager_id = "mgr-1";
                restart_prep_req.expected_manager_id = "mgr-1";
                restart_prep_req.current_run_id = std::string("run-1");
                restart_prep_req.expected_run_id = std::string("run-1");
                restart_prep_req.run_config = &cfg_copy;
                restart_prep_req.run_participant_base = base_copy;
                restart_prep_req.unregistered_peer_path = process::shown_path(diag_yaml);
                restart_prep_req.unregistered_history = hist;
                restart_prep_req.explicit_assignments = assigns;
                restart_prep_req.describe_timeout = scaled_timeout(15s);

                auto prep_diag = launch::detail::prepare_mid_run_individual_start(std::move(restart_prep_req));
                require(prep_diag.ready() && prep_diag.prepared.has_value(),
                        "prepare same-name restart of unregistered Diag failed");
                const SyncPeerStartResult restart_diag = sync_peer_start(
                    dctx.controls,
                    make_runner_start_req(std::move(*prep_diag.prepared), cfg_copy, base_copy, {}, std::move(hist)));
                require(restart_diag.outcome && restart_diag.outcome->completion == runner::PeerStartCompletion::Started,
                        "same-name restart of Diag failed: " +
                            (restart_diag.outcome ? restart_diag.outcome->detail : "none"));
                const control::PeerInfo new_diag = connected_peer_of(*h, "Diag");
                require(new_diag.connection_id > old_diag.connection_id && new_diag.incarnation != old_diag.incarnation,
                        "restarted Diag must have new connection_id and incarnation");

                apply_time_cmd(dctx.controls, runner::Command::make("resume"), "resume after Diag restart");
                eventually([&] { return try_int_value(*h, "Diag", "step_count").value_or(0) >= 3; },
                           "restarted Diag steps cleanly");
                require(read_pid_file(sub / "Diag.pid") != old_diag_pid, "restarted Diag must have new PID");

                dctx.stop();
            });
        require(init_res.report.ok(), "initial unregistered Diag run failed: " + init_res.report.message());
    }
}

// ============================================================================
// Part 3: Pre-spawn capability rejections (0 spawns), mid-run failure local
// reaping & retries (exit-before-start, wire VersionMismatch, fault-scoped
// stall-in-comm-ready), Paused & 0-ECU Pause late-join + pre-first-step Stop
// without forcing Resume, whole-run Stop race, and preceding required-ECU fault.
// ============================================================================
void capability_retry_paused_and_lifecycle_races(const fs::path& ecu, const fs::path&, const fs::path& dir)
{
    std::error_code ec;

    // (a) + (b1-b3) Capability rejections (0 spawns) and local reaping/retry for exit-before-start + wire VersionMismatch.
    {
        const TempDir sub_dir(dir, "capability_and_retry");
        const fs::path& sub = sub_dir.path;
        InvocationTracker tracker(sub / "invocations");
        tracker.enable_in(sub);

        write_file_atomic(sub / "B.behaviour", "pid\nstep-variables\n");
        write_file_atomic(sub / "OldEcu.behaviour", "pid\nstep-variables\n");
        write_file_atomic(sub / "NoLjEcu.behaviour", "pid\nstep-variables\n");
        write_file_atomic(sub / "Flaky.behaviour", "pid\nstep-variables\n");
        write_file_atomic(sub / "test-ecu-old", "OldEcu\n");
        write_sim_yaml(sub, ecu,
                       {{"B"},
                        {"OldEcu", /*enabled=*/false},
                        {"NoLjEcu", /*enabled=*/false},
                        {"Flaky", /*enabled=*/false}});
        const CheckedOccupants checked = check_sim_occupants(sub);
        const config::SimulationConfig& fixed_cfg = checked.config;

        const auto report = run_file_with_driver(recording(sub), "capability/retry", [&](DriverContext& dctx) {
            const std::shared_ptr<control::Hub> h = dctx.hub_latch.wait();
            eventually([&] { return try_int_value(*h, "B", "step_count").value_or(0) >= 3; }, "cap/retry: B running");
            const control::PeerInfo init_b = connected_peer_of(*h, "B");
            const long b_pid = read_pid_file(sub / "B.pid");
            const auto occ_b = occupants_of(fixed_cfg, checked.results, {"B"});

            // Helper for capability rejection checks (prepare rejected + direct Runner Rejected/UnsupportedTarget + 0 spawns).
            const auto verify_unsupported = [&](std::size_t idx, const std::string& name, const std::string& label) {
                auto prep = prepare_registered_mid_run(fixed_cfg, sub, name, occ_b);
                require(!prep.ready() && prep.status == config::detail::IndividualStartStatus::Rejected,
                        label + " must be rejected by prepare_mid_run_individual_start");

                config::ParticipantConfig cfg = fixed_cfg.participants[idx];
                cfg.enabled = true;
                auto described = launch::detail::describe_single_participant(
                    cfg, sub, launch::describe_by_running(scaled_timeout(15s), sub));
                require(described.result.status == config::ParticipantStatus::Described,
                        label + " live describe should succeed");

                runner::PeerStartRequest direct;
                direct.participant = name;
                direct.effective_participant = cfg;
                direct.result = described.result;
                direct.working_directory = process::shown_path(sub);
                const SyncPeerStartResult r = sync_peer_start(dctx.controls, std::move(direct));
                require(r.decision && !r.decision->accepted &&
                            r.decision->rejection == runner::PeerStartRejection::UnsupportedTarget,
                        "Runner must reject " + label + " with UnsupportedTarget");
                require(r.outcome && r.outcome->completion == runner::PeerStartCompletion::Rejected,
                        label + " outcome must be Rejected");
                require(tracker.count(name, "spawn") == 0, label + " must have 0 spawns");
            };

            // (a1) Old binary (test-ecu-old).
            verify_unsupported(1, "OldEcu", "test-ecu-old");

            // (a2) Non-late-join binary (test-ecu-describe-control silkit 2).
            write_file_atomic(sub / "test-ecu-describe-control", "silkit 2\n");
            try
            {
                verify_unsupported(2, "NoLjEcu", "non-late-join binary");
            }
            catch (...)
            {
                fs::remove(sub / "test-ecu-describe-control", ec);
                throw;
            }
            fs::remove(sub / "test-ecu-describe-control", ec);

            // (b1) exit-before-start 7 -> locally reaped, B unaffected.
            {
                write_file_atomic(sub / "Flaky.behaviour", "exit-before-start 7\npid\nstep-variables\n");
                auto prep = prepare_registered_mid_run(fixed_cfg, sub, "Flaky", occ_b);
                require(prep.ready() && prep.prepared.has_value(), "prepare Flaky exit-before-start failed");
                const std::int64_t b_steps_0 = int_value_of(*h, "B", "step_count");
                const SyncPeerStartResult r = sync_peer_start(
                    dctx.controls, make_runner_start_req(std::move(*prep.prepared), fixed_cfg, sub, occ_b));
                require(r.decision && r.decision->accepted, "exit-before-start should be accepted for spawn");
                require(r.outcome && r.outcome->completion == runner::PeerStartCompletion::Failed,
                        "exit-before-start must complete as Failed");
                require(r.outcome->exit.has_value() && r.outcome->exit->code == 7,
                        "exit-before-start must preserve exit code 7");
                const auto spawns = tracker.matching("Flaky", "spawn");
                require(spawns.size() == 1, "expected 1 Flaky spawn for exit-before-start");
                eventually([&] { return !process_alive(spawns.back().pid); }, "reap of exit-before-start Flaky");
                eventually([&] { return try_int_value(*h, "B", "step_count").value_or(0) >= b_steps_0 + 3; },
                           "B unaffected by Flaky exit-before-start");
            }

            // (b2) wire VersionMismatch -> locally reaped, B unaffected.
            {
                write_file_atomic(sub / "Flaky.behaviour", "wrong-wire-version\npid\nstep-variables\n");
                auto prep = prepare_registered_mid_run(fixed_cfg, sub, "Flaky", occ_b);
                require(prep.ready() && prep.prepared.has_value(), "prepare Flaky wrong-wire-version failed");
                const std::int64_t b_steps_0 = int_value_of(*h, "B", "step_count");
                const SyncPeerStartResult r = sync_peer_start(
                    dctx.controls, make_runner_start_req(std::move(*prep.prepared), fixed_cfg, sub, occ_b));
                require(r.decision && r.decision->accepted, "wrong-wire-version should be accepted for spawn");
                require(r.outcome && r.outcome->completion == runner::PeerStartCompletion::Failed,
                        "wrong-wire-version must complete as Failed");
                require(r.outcome->detail.find("version mismatch") != std::string::npos,
                        "wrong-wire-version detail should mention version mismatch, got: " + r.outcome->detail);
                const auto spawns = tracker.matching("Flaky", "spawn");
                require(spawns.size() == 2, "expected 2 Flaky spawns after wrong-wire-version");
                eventually([&] { return !process_alive(spawns.back().pid); }, "reap of wrong-wire-version Flaky");
                eventually([&] { return try_int_value(*h, "B", "step_count").value_or(0) >= b_steps_0 + 3; },
                           "B unaffected by Flaky wrong-wire-version");
            }

            // (b3) Retry Flaky with healthy behaviour -> succeeds cleanly alongside B.
            {
                write_file_atomic(sub / "Flaky.behaviour", "pid\nstep-variables\n");
                start_registered_peer(dctx.controls, fixed_cfg, sub, "Flaky", occ_b, "Flaky retry");
                eventually([&] { return try_int_value(*h, "Flaky", "step_count").value_or(0) >= 3; },
                           "Flaky retry stepping");
                const control::PeerInfo b_now = connected_peer_of(*h, "B");
                require(b_now.connection_id == init_b.connection_id && b_now.incarnation == init_b.incarnation &&
                            process_alive(b_pid),
                        "B must remain intact across all Flaky failures and retry");
            }

            dctx.stop();
        });
        require(confirmations(report, "Flaky") == std::vector<std::string>{started},
                "failed starts must not produce an event before retry");
    }

    // (b4) Fault-scoped start_timeout_ms: stall-in-comm-ready locally reaps without hurting B, then retry succeeds.
    {
        const TempDir sub_dir(dir, "stall_timeout_retry");
        const fs::path& sub = sub_dir.path;
        InvocationTracker tracker(sub / "invocations");
        tracker.enable_in(sub);

        write_file_atomic(sub / "B.behaviour", "pid\nstep-variables\n");
        write_file_atomic(sub / "Stall.behaviour", "stall-in-comm-ready\npid\nstep-variables\n");
        write_sim_yaml(sub, ecu, {{"B"}, {"Stall", /*enabled=*/false}});
        const CheckedOccupants checked = check_sim_occupants(sub);
        const config::SimulationConfig& fixed_cfg = checked.config;

        launch::RunRequest asked = sim_of(sub);
        // Scoped exclusively to this timeout-fault test with headroom for loaded/MSYS2/TSan hosts.
        asked.host.start_timeout_ms = scaled_timeout(5000ms).count();

        run_file_with_driver(asked, "stall timeout/retry", [&](DriverContext& dctx) {
            const std::shared_ptr<control::Hub> h = dctx.hub_latch.wait();
            eventually([&] { return try_int_value(*h, "B", "step_count").value_or(0) >= 3; }, "stall test: B running");
            const control::PeerInfo init_b = connected_peer_of(*h, "B");
            const auto occ_b = occupants_of(fixed_cfg, checked.results, {"B"});

            auto prep_stall = prepare_registered_mid_run(fixed_cfg, sub, "Stall", occ_b);
            require(prep_stall.ready() && prep_stall.prepared.has_value(), "prepare Stall failed");
            const SyncPeerStartResult r_stall = sync_peer_start(
                dctx.controls, make_runner_start_req(std::move(*prep_stall.prepared), fixed_cfg, sub, occ_b));
            require(r_stall.decision && r_stall.decision->accepted, "Stall should be accepted for spawn");
            require(r_stall.outcome && r_stall.outcome->completion == runner::PeerStartCompletion::Failed,
                    "stall-in-comm-ready must fail by start_timeout_ms");
            const auto spawns = tracker.matching("Stall", "spawn");
            require(spawns.size() == 1, "expected 1 Stall spawn");
            eventually([&] { return !process_alive(spawns.back().pid); }, "OS reap of stalled Stall");

            const std::int64_t b_steps_0 = int_value_of(*h, "B", "step_count");
            eventually([&] { return try_int_value(*h, "B", "step_count").value_or(0) >= b_steps_0 + 3; },
                       "B unaffected after Stall timeout reap");

            write_file_atomic(sub / "Stall.behaviour", "pid\nstep-variables\n");
            start_registered_peer(dctx.controls, fixed_cfg, sub, "Stall", occ_b, "Stall retry");
            eventually([&] { return try_int_value(*h, "Stall", "step_count").value_or(0) >= 3; },
                       "Stall retry stepping");
            const control::PeerInfo b_now = connected_peer_of(*h, "B");
            require(b_now.connection_id == init_b.connection_id && b_now.incarnation == init_b.incarnation,
                    "B connection changed during Stall timeout/retry");

            dctx.stop();
        });
    }

    // (c) Paused AND 0-ECU Pause mid-run late-join + pre-first-step individual Stop WITHOUT forcing Resume.
    {
        const TempDir sub_dir(dir, "paused_and_zero_ecu_pause");
        const fs::path& sub = sub_dir.path;
        InvocationTracker tracker(sub / "invocations");
        tracker.enable_in(sub);

        write_file_atomic(sub / "B.behaviour", "pid\nstep-variables\n");
        write_file_atomic(sub / "Late.behaviour", "pid\nstep-variables\n");
        write_sim_yaml(sub, ecu, {{"B"}, {"Late", /*enabled=*/false}}, {}, /*time_step_ms=*/10);
        const CheckedOccupants checked = check_sim_occupants(sub);
        const config::SimulationConfig& fixed_cfg = checked.config;

        const auto report = run_file_with_driver(recording(sub, /*start_paused=*/true), "paused/0-ECU pause", [&](DriverContext& dctx) {
            struct PeerHoldGuard
            {
                std::atomic<bool> comm_ready{false};
                std::optional<ParticipantRuntime> peer_hold;
                std::thread hold_starter;

                void release() noexcept
                {
                    if (peer_hold)
                    {
                        try
                        {
                            static_cast<void>(peer_hold->complete_communication_ready());
                        }
                        catch (...)
                        {
                        }
                    }
                    if (hold_starter.joinable())
                    {
                        hold_starter.join();
                    }
                    if (peer_hold)
                    {
                        try
                        {
                            peer_hold->stop("release pre-first-step hold");
                        }
                        catch (...)
                        {
                        }
                    }
                    peer_hold.reset();
                }

                ~PeerHoldGuard() noexcept { release(); }
            } hold_guard;

            const std::shared_ptr<control::Hub> h = dctx.hub_latch.wait();
            require(dctx.controls.time().wait_paused(scaled_timeout(30s)) == std::optional<SimTime>(SimTime{}),
                    "paused test: initial pause at 0");
            run_until_and_wait_paused(dctx.controls, 50, "paused test: advance to 50ms");
            eventually([&] { return try_int_value(*h, "B", "last_step_ms").value_or(-1) >= 50; },
                       "paused test: B reached 50ms");

            // Read the active run's registry URI from B's recorded spawn arguments so a test-only
            // autonomous virtual-time participant held in CommunicationInitialized keeps SIL Kit
            // from immediately granting Late's first step at 50ms while paused.
            std::string run_registry_uri;
            {
                const auto spawns = tracker.matching("B", "spawn");
                require(!spawns.empty(), "paused test: missing B spawn record");
                const auto& args = spawns.front().args;
                for (std::size_t i = 0; i + 1 < args.size(); ++i)
                {
                    if (args[i] == "--registry-uri")
                    {
                        run_registry_uri = args[i + 1];
                        break;
                    }
                }
                require(!run_registry_uri.empty(), "paused test: missing --registry-uri in B args");
            }

            {
                ParticipantRuntimeOptions hold_opts;
                hold_opts.participant_name = "PeerHold";
                hold_opts.registry_uri = run_registry_uri;
                hold_opts.lifecycle_mode = LifecycleMode::Autonomous;
                hold_opts.virtual_time = VirtualTimeOptions{.step = 10ms};
                hold_guard.peer_hold.emplace(std::move(hold_opts));
                hold_guard.peer_hold->set_step_handler([](SimTime, SimDuration) {});
                hold_guard.peer_hold->set_communication_ready_handler_async(
                    [&] { hold_guard.comm_ready.store(true, std::memory_order_release); });
                hold_guard.hold_starter = std::thread([&] {
                    try
                    {
                        hold_guard.peer_hold->start(scaled_timeout(30s));
                    }
                    catch (...)
                    {
                    }
                });
                eventually([&] { return hold_guard.comm_ready.load(std::memory_order_acquire); },
                           "paused test: PeerHold reached CommunicationInitialized");
            }

            // (c1) Paused (with B running) late-join Late + pre-first-step individual Stop without forcing Resume.
            const auto occ_b = occupants_of(fixed_cfg, checked.results, {"B"});
            {
                start_registered_peer(dctx.controls, fixed_cfg, sub, "Late", occ_b, "paused test");
                const runner::RunState st = dctx.controls.state();
                require(st.paused && st.paused_at_ns == std::optional<std::int64_t>(50'000'000),
                        "paused test: mid-run late-join must not force Resume or advance now");

                const control::PeerInfo late_info = connected_peer_of(*h, "Late");
                require(late_info.first_step_origin == control::FirstStepOrigin::Unknown,
                        "paused test: Late must have FirstStepOrigin::Unknown");
                require(!late_info.first_step.has_value(),
                        "paused test: Late first_step must remain unobserved while paused pre-first-step");

                const SyncPeerStopResult stop_late =
                    sync_peer_stop(dctx.controls, "Late", late_info.connection_id, late_info.incarnation);
                require(stop_late.outcome && stop_late.outcome->completion == runner::PeerStopCompletion::Stopped,
                        "paused test: pre-first-step Stop of Late failed");
                const runner::RunState st_after = dctx.controls.state();
                require(st_after.paused && st_after.paused_at_ns == std::optional<std::int64_t>(50'000'000),
                        "paused test: pre-first-step Stop must keep paused at 50ms");
            }

            // (c2) Stop B -> 0-ECU Pause at 50ms -> late-join Late -> pre-first-step Stop -> restart Late & step.
            {
                const control::PeerInfo b_info = connected_peer_of(*h, "B");
                const SyncPeerStopResult stop_b =
                    sync_peer_stop(dctx.controls, "B", b_info.connection_id, b_info.incarnation);
                require(stop_b.outcome && stop_b.outcome->completion == runner::PeerStopCompletion::Stopped,
                        "0-ECU pause: stop B failed");

                start_registered_peer(dctx.controls, fixed_cfg, sub, "Late", {}, "0-ECU pause");
                const runner::RunState st1 = dctx.controls.state();
                require(st1.paused && st1.paused_at_ns == std::optional<std::int64_t>(50'000'000),
                        "0-ECU pause: late-join must keep paused at 50ms");
                const control::PeerInfo late1 = connected_peer_of(*h, "Late");
                require(!late1.first_step.has_value(),
                        "0-ECU pause: Late first_step must remain unobserved pre-first-step");

                const SyncPeerStopResult stop1 =
                    sync_peer_stop(dctx.controls, "Late", late1.connection_id, late1.incarnation);
                require(stop1.outcome && stop1.outcome->completion == runner::PeerStopCompletion::Stopped,
                        "0-ECU pause: pre-first-step Stop failed");

                hold_guard.release();

                start_registered_peer(dctx.controls, fixed_cfg, sub, "Late", {}, "0-ECU pause #2");
                step_and_wait_paused(dctx.controls, 10, 60, "0-ECU pause: step Late to 60ms");
                eventually(
                    [&] {
                        const auto info = find_peer_info(*h, "Late");
                        return info && info->first_step.has_value() &&
                               try_int_value(*h, "Late", "last_step_ms") == std::optional<std::int64_t>(60);
                    },
                    "0-ECU pause: Late executes cleanly through 60ms");
            }

            hold_guard.release();
            dctx.stop();
        });
        require(confirmations(report, "Late") == std::vector<std::string>{started, stopped, started, stopped, started},
                "same-time starts and stops must survive in order, even without a first step");
        for (const auto& event : report.run->scenario.timeline_record->events())
        {
            if (event.participant == "Late" && event.text.starts_with("Runner: "))
            {
                require(event.at == SimTime{} + 50ms, "paused confirmations must use the current virtual time");
            }
        }
    }

    // (d1) Whole-run Stop race: in-flight mid-run start -> HandedOver; post-stop request -> NotRunning.
    {
        const TempDir sub_dir(dir, "whole_run_stop_race");
        const fs::path& sub = sub_dir.path;

        const fs::path gate_connect = sub / "never_released_connect.go";
        write_file_atomic(sub / "B.behaviour", "pid\nstep-variables\n");
        write_file_atomic(sub / "Late.behaviour",
                          "wait-file-before-connect " + process::shown_path(gate_connect) + "\npid\nstep-variables\n");
        write_sim_yaml(sub, ecu, {{"B"}, {"Late", /*enabled=*/false}});
        const CheckedOccupants checked = check_sim_occupants(sub);
        const config::SimulationConfig& fixed_cfg = checked.config;

        const auto report = run_file_with_driver(recording(sub), "whole-run stop race", [&](DriverContext& dctx) {
            const std::shared_ptr<control::Hub> h = dctx.hub_latch.wait();
            eventually([&] { return try_int_value(*h, "B", "step_count").value_or(0) >= 3; }, "stop race: B running");
            const auto occ_b = occupants_of(fixed_cfg, checked.results, {"B"});
            auto prep = prepare_registered_mid_run(fixed_cfg, sub, "Late", occ_b);
            require(prep.ready() && prep.prepared.has_value(), "stop race: prepare Late failed");

            auto dec_p = std::make_shared<std::promise<runner::PeerStartDecision>>();
            auto dec_f = dec_p->get_future();
            auto out_p = std::make_shared<std::promise<runner::PeerStartOutcome>>();
            auto out_f = out_p->get_future();

            runner::PeerStartRequest req = make_runner_start_req(std::move(*prep.prepared), fixed_cfg, sub, occ_b);
            req.on_decision = [dec_p](const runner::PeerStartDecision& d) { dec_p->set_value(d); };
            req.on_complete = [out_p](const runner::PeerStartOutcome& o) { out_p->set_value(o); };

            const runner::PeerStartIntake intake = dctx.controls.request_peer_start(std::move(req));
            require(intake.accepted_for_watch, "stop race: intake rejected");
            require(dec_f.wait_for(scaled_timeout(30s)) == std::future_status::ready,
                    "stop race: timed out waiting for Late decision");
            require(dec_f.get().accepted, "stop race: Late must be accepted before global stop");

            dctx.stop();

            require(out_f.wait_for(scaled_timeout(30s)) == std::future_status::ready,
                    "stop race: timed out waiting for Late HandedOver outcome");
            const runner::PeerStartOutcome outcome = out_f.get();
            require(outcome.completion == runner::PeerStartCompletion::HandedOver,
                    "stop race: in-flight start must complete as HandedOver");

            runner::PeerStartRequest late_req;
            late_req.participant = "Late";
            const runner::PeerStartIntake after_stop = dctx.controls.request_peer_start(std::move(late_req));
            require(!after_stop.accepted_for_watch && after_stop.rejection == runner::PeerStartRejection::NotRunning,
                    "post-stop peer start must reject with NotRunning");
        });
        require(confirmations(report, "Late").empty(), "handed-over start must not create a confirmation");
    }

    // (d2) Preceding required-ECU fault (exit-on-file) -> PrecedingFault, 0 spawns of Late, failed_participant preserved.
    {
        const TempDir sub_dir(dir, "preceding_required_fault");
        const fs::path& sub = sub_dir.path;
        InvocationTracker tracker(sub / "invocations");
        tracker.enable_in(sub);

        const fs::path crash_req = sub / "crash_req.go";
        write_file_atomic(sub / "Req.behaviour",
                          "pid\nstep-variables\nexit-on-file " + process::shown_path(crash_req) + " 42\n");
        write_file_atomic(sub / "Late.behaviour", "pid\nstep-variables\n");
        write_sim_yaml(sub, ecu, {{"Req", /*enabled=*/true, /*required=*/true}, {"Late", /*enabled=*/false}});
        const CheckedOccupants checked = check_sim_occupants(sub);
        const config::SimulationConfig& fixed_cfg = checked.config;

        const launch::RunReport report = run_file_with_driver(
            recording(sub), "preceding fault",
            [&](DriverContext& dctx) {
                const std::shared_ptr<control::Hub> h = dctx.hub_latch.wait();
                eventually([&] { return try_int_value(*h, "Req", "step_count").value_or(0) >= 3; },
                           "preceding fault: Req running");

                const auto occ_req = occupants_of(fixed_cfg, checked.results, {"Req"});
                auto prep = prepare_registered_mid_run(fixed_cfg, sub, "Late", occ_req);
                require(prep.ready() && prep.prepared.has_value(), "preceding fault: prepare Late failed");

                runner::PeerStartRequest req =
                    make_runner_start_req(std::move(*prep.prepared), fixed_cfg, sub, occ_req);
                auto orig_before_spawn = std::move(req.before_spawn);
                req.before_spawn = [orig_before_spawn = std::move(orig_before_spawn), crash_req,
                                    h]() -> runner::PeerStartRevalidation {
                    write_file_atomic(crash_req, "crash\n");
                    eventually(
                        [&] {
                            const auto info = find_peer_info(*h, "Req");
                            return !info || !info->connected;
                        },
                        "Hub observes Req disconnected");
                    return orig_before_spawn ? orig_before_spawn() : runner::PeerStartRevalidation{.ok = true};
                };

                const SyncPeerStartResult r = sync_peer_start(dctx.controls, std::move(req));
                require(r.intake.accepted_for_watch, "preceding fault: intake should accept for watch");
                require(r.decision && !r.decision->accepted &&
                            r.decision->rejection == runner::PeerStartRejection::PrecedingFault,
                        "preceding fault must reject Late with PrecedingFault");
                require(r.outcome && r.outcome->completion == runner::PeerStartCompletion::Rejected,
                        "preceding fault outcome must be Rejected");
                require(tracker.count("Late", "spawn") == 0, "Late must have 0 spawns on PrecedingFault");
            },
            /*expect_ok=*/false);
        require(!report.ok() && report.run.has_value(), "preceding fault run must fail with RunOutcome");
        require(confirmations(report, "Late").empty(), "rejected start must not create a confirmation");
        require(confirmations(report, "Req") == std::vector<std::string>{started, "Runner: ECU failure confirmed"},
                "required ECU failure must be recorded without a normal stop");
        require(report.run->end.failed_participant == "Req",
                "preceding fault must preserve failed_participant == 'Req', got '" +
                    report.run->end.failed_participant + "'");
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
        if (part == "freerun_simple_can_stop_and_same_name_restart")
        {
            freerun_simple_can_stop_and_same_name_restart(ecu, helper, scratch);
        }
        else if (part == "standby_late_join_initial_individual_restart_and_fixed_config_rejection")
        {
            standby_late_join_initial_individual_restart_and_fixed_config_rejection(ecu, helper, scratch);
        }
        else if (part == "capability_retry_paused_and_lifecycle_races")
        {
            capability_retry_paused_and_lifecycle_races(ecu, helper, scratch);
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
    vehicle_sil::test::FailureTrace capture("launch_late_join", argc > 1 ? argv[argc - 1] : "unknown");
    return capture.finish(run_case(argc, argv));
}
