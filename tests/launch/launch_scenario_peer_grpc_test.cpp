// SPDX-License-Identifier: MIT
//
// Real gRPC Control Server integration tests for static YAML ECU lifecycle scenarios:
// Verifies external StartPeer, StopPeer, Write, WriteBound, and ForgetPeer are rejected with
// FAILED_PRECONDITION (`vehicle-sil-reason: scenario-running`) across startup/active waits,
// stopped gaps, post-restart active run, failure tail, and shutdown while global Stop still works
// cleanly with zero lingering child processes.
#include "failure_trace.hpp"
#include "launch_late_join_grpc_support.hpp"

#include "vehicle_sil/launch/events.hpp"

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <filesystem>
#include <mutex>
#include <sstream>
#include <string>
#include <string_view>
#include <vector>

namespace {

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::launch_late_join_test;
using namespace vehicle_sil::launch_late_join_grpc_test;
using vehicle_sil::control::v1::ForgetPeerReply;
using vehicle_sil::control::v1::ForgetPeerRequest;
namespace fs = std::filesystem;

constexpr const char* kAdminToken = "scenario-lifecycle-admin-token";

fs::path write_admin_credentials(const fs::path& dir)
{
    const fs::path path = dir / "creds.txt";
    write_file_atomic(path, std::string("admin admin-user ") + kAdminToken + "\n");
    return path;
}

class LifecycleEventLatch final : public launch::EventStream
{
public:
    LifecycleEventLatch(scenario::StepKind target_kind, scenario::StepStatus target_status)
      : launch::EventStream([](std::string_view bytes) { return launch::EventWrite{bytes.size()}; }, nullptr),
        target_kind_(target_kind), target_status_(target_status)
    {
    }

    void control_server(const std::string& address, bool tls, bool credentials) override
    {
        {
            const std::lock_guard lock(mu_);
            addr_ = address;
        }
        cv_.notify_all();
        launch::EventStream::control_server(address, tls, credentials);
    }

    void scenario_step(const scenario::ScenarioStepRun& step) override
    {
        if (step.kind == target_kind_ && step.status == target_status_)
        {
            {
                const std::lock_guard lock(mu_);
                reached_ = true;
            }
            cv_.notify_all();
        }
        launch::EventStream::scenario_step(step);
    }

    void abort(std::string reason)
    {
        {
            const std::lock_guard lock(mu_);
            if (aborted_.empty())
            {
                aborted_ = std::move(reason);
            }
        }
        cv_.notify_all();
    }

    std::string wait_addr()
    {
        std::unique_lock lock(mu_);
        require(cv_.wait_for(lock, scaled_timeout(30s), [&] { return !addr_.empty() || !aborted_.empty(); }),
                "timed out waiting for control server address");
        require(!addr_.empty(), "run ended before control server started: " + aborted_);
        return addr_;
    }

    void wait_step(const std::string& label)
    {
        std::unique_lock lock(mu_);
        require(cv_.wait_for(lock, scaled_timeout(30s), [&] { return reached_ || !aborted_.empty(); }),
                label + ": timed out waiting for scenario step event");
        require(reached_, label + ": run ended before target scenario step event: " + aborted_);
    }

private:
    scenario::StepKind target_kind_;
    scenario::StepStatus target_status_;
    std::mutex mu_;
    std::condition_variable cv_;
    std::string addr_;
    bool reached_ = false;
    std::string aborted_;
};

runner::RunControls::Observers make_control_observers(launch::RunEventSink* sink)
{
    runner::RunControls::Observers out;
    out.on_phase = [sink](runner::Phase phase) { sink->phase(phase); };
    out.on_command = [sink](const runner::Command& c, std::string_view source) { sink->command(c, source); };
    out.on_state = [sink](const runner::RunState& state) { sink->state(state); };
    return out;
}

GrpcCallStatus call_write_int(ControlService::Stub& stub, const std::string& peer, const std::string& var_name,
                              std::int64_t value, const std::string& token)
{
    grpc::ClientContext ctx;
    prepare_client_ctx(ctx, 20s, token);
    WriteRequest req;
    auto* pw = req.add_writes();
    pw->set_peer(peer);
    pw->set_name(var_name);
    pw->mutable_value()->set_i(value);
    WriteReply rep;
    const grpc::Status st = stub.Write(&ctx, req, &rep);
    return GrpcCallStatus{st, trailing_reason(ctx)};
}

GrpcCallStatus call_forget_peer(ControlService::Stub& stub, const std::string& peer, const std::string& token)
{
    grpc::ClientContext ctx;
    prepare_client_ctx(ctx, 20s, token);
    ForgetPeerRequest req;
    req.set_peer(peer);
    ForgetPeerReply rep;
    const grpc::Status st = stub.ForgetPeer(&ctx, req, &rep);
    return GrpcCallStatus{st, trailing_reason(ctx)};
}

void assert_all_external_ops_rejected(ControlService::Stub& stub, const std::string& target_peer,
                                      std::uint64_t conn_id, const std::string& inc, const std::string& start_peer,
                                      const std::string& phase_label)
{
    const StartPeerCallResult sp = call_start_peer(stub, start_peer, {}, 0, kAdminToken);
    require(sp.status.error_code() == grpc::StatusCode::FAILED_PRECONDITION && sp.reason == "scenario-running",
            phase_label + ": StartPeer expected FAILED_PRECONDITION/scenario-running, got code=" +
                std::to_string(static_cast<int>(sp.status.error_code())) + " reason=" + sp.reason);

    const StopPeerCallResult stp = call_stop_peer(stub, target_peer, conn_id, inc, 0, kAdminToken);
    require(stp.status.error_code() == grpc::StatusCode::FAILED_PRECONDITION && stp.reason == "scenario-running",
            phase_label + ": StopPeer expected FAILED_PRECONDITION/scenario-running, got code=" +
                std::to_string(static_cast<int>(stp.status.error_code())) + " reason=" + stp.reason);

    const GrpcCallStatus wr = call_write_int(stub, target_peer, "u", 7, kAdminToken);
    require(wr.status.error_code() == grpc::StatusCode::FAILED_PRECONDITION && wr.reason == "scenario-running",
            phase_label + ": Write expected FAILED_PRECONDITION/scenario-running, got code=" +
                std::to_string(static_cast<int>(wr.status.error_code())) + " reason=" + wr.reason);

    const WriteBoundCallResult wb = call_write_bound_int(stub, target_peer, "u", 7, conn_id, inc, kAdminToken);
    require(wb.status.error_code() == grpc::StatusCode::FAILED_PRECONDITION && wb.reason == "scenario-running",
            phase_label + ": WriteBound expected FAILED_PRECONDITION/scenario-running, got code=" +
                std::to_string(static_cast<int>(wb.status.error_code())) + " reason=" + wb.reason);

    const GrpcCallStatus fp = call_forget_peer(stub, target_peer, kAdminToken);
    require(fp.status.error_code() == grpc::StatusCode::FAILED_PRECONDITION && fp.reason == "scenario-running",
            phase_label + ": ForgetPeer expected FAILED_PRECONDITION/scenario-running, got code=" +
                std::to_string(static_cast<int>(fp.status.error_code())) + " reason=" + fp.reason);
}

void part_real_grpc_rejects_external_ops_across_lifecycle_phases(const fs::path& ecu, const fs::path& scratch)
{
    // 1. Active wait -> stopped gap -> post-restart active wait -> global Stop.
    {
        const TempDir sub_dir(scratch, "grpc_lifecycle_phases");
        const fs::path& sub = sub_dir.path;
        InvocationTracker tracker(sub / "invocations");
        tracker.enable_in(sub);
        const fs::path creds = write_admin_credentials(sub);

        write_file_atomic(sub / "A.behaviour", "pid\nstep-variables\nrange-variables\nstep-ms 10\n");
        write_file_atomic(sub / "B.behaviour", "pid\nstep-variables\nrange-variables\nstep-ms 10\n");
        write_sim_yaml(sub, ecu, {{"A"}, {"B"}}, {}, /*time_step_ms=*/10);

        const fs::path scn = sub / "lifecycle.yaml";
        write_file_atomic(scn,
                          "vehicle_sil_scenario: 2\n"
                          "steps:\n"
                          "  - at_ms: 400\n"
                          "    stop: B\n"
                          "  - after_ms: 5000\n"
                          "    start: B\n"
                          "  - after_ms: 30000\n"
                          "    expect: { A.step_count: { ge: 1 } }\n");

        launch::RunRequest asked = sim_of(sub, /*start_paused=*/false);
        asked.intent.scenario = process::shown_path(scn);
        asked.intent.speed = 1.0; // real-time pacing with wide windows + EventStream step latch
        asked.host.control.emplace().listen = "127.0.0.1:0";
        asked.host.control->credentials = process::shown_path(creds);

        LifecycleEventLatch event_latch(scenario::StepKind::Stop, scenario::StepStatus::Passed);
        runner::StopRequests stops;
        runner::RunControls controls(stops, /*start_paused=*/false, make_control_observers(&event_latch),
                                     /*scenario=*/true, /*allow_scenarios=*/false);
        controls.set_control_server(true);
        HubLatch hub_latch;
        runner::RunObservers obs;
        obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { hub_latch.set(h); };
        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &event_latch;

        std::exception_ptr driver_err;
        long a_pid = 0, b_pid1 = 0, b_pid2 = 0;
        JoinGuard driver(
            std::thread([&] {
                try
                {
                    const auto h = hub_latch.wait();
                    auto channel = grpc::CreateChannel(event_latch.wait_addr(), grpc::InsecureChannelCredentials());
                    auto stub = ControlService::NewStub(channel);

                    eventually([&] { return try_int_value(*h, "A", "step_count").value_or(0) >= 2; },
                               "grpc_lifecycle: A stepping");
                    const control::PeerInfo a_info = connected_peer_of(*h, "A");
                    a_pid = read_pid_file(sub / "A.pid");
                    b_pid1 = read_pid_file(sub / "B.pid");

                    // Phase 1: Initial active wait before stop: B.
                    assert_all_external_ops_rejected(*stub, "A", a_info.connection_id, a_info.incarnation, "B",
                                                     "phase1-active-wait");

                    // Phase 2: Stopped gap signaled directly by EventStream when `stop: B` confirms
                    // (giving the full 5000ms stopped-gap window without polling lag).
                    event_latch.wait_step("grpc_lifecycle: stop B passed");
                    eventually(
                        [&] {
                            const auto b = find_peer_info(*h, "B");
                            return (!b.has_value() || !b->connected) && !process_alive(b_pid1);
                        },
                        "grpc_lifecycle: B stopped in gap");
                    assert_all_external_ops_rejected(*stub, "A", a_info.connection_id, a_info.incarnation, "B",
                                                     "phase2-stopped-gap");

                    // Phase 3: Post-restart active phase (B restarted with generation >= 2).
                    eventually(
                        [&] {
                            const auto b = find_peer_info(*h, "B");
                            return b.has_value() && b->connected && b->generation >= 2;
                        },
                        "grpc_lifecycle: B restarted gen >= 2");
                    b_pid2 = read_pid_file(sub / "B.pid");
                    assert_all_external_ops_rejected(*stub, "A", a_info.connection_id, a_info.incarnation, "B",
                                                     "phase3-post-restart");

                    // Phase 4: Global Stop MUST still succeed and terminate cleanly.
                    const GrpcCallStatus gs = call_global_stop(*stub, "test lifecycle global stop", kAdminToken);
                    require(gs.status.ok(), "grpc_lifecycle: global Stop must succeed: " + gs.status.error_message());
                }
                catch (...)
                {
                    driver_err = std::current_exception();
                    request_global_stop(stops, controls);
                }
            }),
            [&] {
                event_latch.abort("exited");
                hub_latch.abort("exited");
                request_global_stop(stops, controls);
            });

        const launch::RunReport rep = launch::run_file(asked, obs, lent);
        event_latch.abort(rep.message());
        hub_latch.abort(rep.message());
        driver.join();
        if (driver_err)
        {
            std::rethrow_exception(driver_err);
        }
        require(rep.run && rep.run->scenario.result &&
                    rep.run->scenario.result->status == scenario::ScenarioStatus::Incomplete,
                "grpc_lifecycle: global Stop during long wait should end Incomplete");
        if (a_pid > 0) eventually([&] { return !process_alive(a_pid); }, "grpc_lifecycle: A reaped");
        if (b_pid1 > 0) eventually([&] { return !process_alive(b_pid1); }, "grpc_lifecycle: B gen1 reaped");
        if (b_pid2 > 0) eventually([&] { return !process_alive(b_pid2); }, "grpc_lifecycle: B gen2 reaped");
    }

    // 2. Failure-tail phase (--record-after-fail-ms) also rejects external ops while global Stop works cleanly.
    {
        const TempDir sub_dir(scratch, "grpc_lifecycle_fail_tail");
        const fs::path& sub = sub_dir.path;
        const fs::path creds = write_admin_credentials(sub);

        write_file_atomic(sub / "A.behaviour", "pid\nstep-variables\nrange-variables\nstep-ms 10\n");
        write_file_atomic(sub / "B.behaviour", "pid\nstep-variables\nrange-variables\nstep-ms 10\n");
        write_sim_yaml(sub, ecu, {{"A"}, {"B"}}, {}, /*time_step_ms=*/10);

        const fs::path scn = sub / "fail_tail.yaml";
        write_file_atomic(scn,
                          "vehicle_sil_scenario: 2\n"
                          "steps:\n"
                          "  - at_ms: 50\n"
                          "    stop: B\n"
                          "  - after_ms: 50\n"
                          "    expect: { A.step_count: 999999 }\n");

        launch::RunRequest asked = sim_of(sub, /*start_paused=*/false);
        asked.intent.scenario = process::shown_path(scn);
        asked.intent.speed = 1.0;
        asked.intent.record_after_fail_ms = 60000;
        asked.host.timeline = process::shown_path(sub / "fail_tail.timeline.json");
        asked.host.control.emplace().listen = "127.0.0.1:0";
        asked.host.control->credentials = process::shown_path(creds);

        LifecycleEventLatch event_latch(scenario::StepKind::Expect, scenario::StepStatus::Failed);
        runner::StopRequests stops;
        runner::RunControls controls(stops, /*start_paused=*/false, make_control_observers(&event_latch),
                                     /*scenario=*/true, /*allow_scenarios=*/false);
        controls.set_control_server(true);
        HubLatch hub_latch;
        runner::RunObservers obs;
        obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { hub_latch.set(h); };
        launch::RunLent lent;
        lent.controls = &controls;
        lent.events = &event_latch;

        std::exception_ptr driver_err;
        long a_pid = 0;
        JoinGuard driver(
            std::thread([&] {
                try
                {
                    const auto h = hub_latch.wait();
                    auto channel = grpc::CreateChannel(event_latch.wait_addr(), grpc::InsecureChannelCredentials());
                    auto stub = ControlService::NewStub(channel);

                    // Wait deterministically via EventStream until step 2 fails and FailingTail begins.
                    event_latch.wait_step("grpc_fail_tail: step 2 failed");
                    const control::PeerInfo a_info = connected_peer_of(*h, "A");
                    a_pid = read_pid_file(sub / "A.pid");

                    assert_all_external_ops_rejected(*stub, "A", a_info.connection_id, a_info.incarnation, "B",
                                                     "phase-failure-tail");

                    const GrpcCallStatus gs = call_global_stop(*stub, "stop failure tail", kAdminToken);
                    require(gs.status.ok(), "grpc_fail_tail: global Stop must succeed: " + gs.status.error_message());
                }
                catch (...)
                {
                    driver_err = std::current_exception();
                    request_global_stop(stops, controls);
                }
            }),
            [&] {
                event_latch.abort("exited");
                hub_latch.abort("exited");
                request_global_stop(stops, controls);
            });

        const launch::RunReport rep = launch::run_file(asked, obs, lent);
        event_latch.abort(rep.message());
        hub_latch.abort(rep.message());
        driver.join();
        if (driver_err)
        {
            std::rethrow_exception(driver_err);
        }
        require(rep.run && rep.run->scenario.result &&
                    rep.run->scenario.result->status == scenario::ScenarioStatus::Failed,
                "grpc_fail_tail: scenario must end Failed");
        if (a_pid > 0) eventually([&] { return !process_alive(a_pid); }, "grpc_fail_tail: A reaped");
    }
}

int run_case(int argc, char** argv)
{
    if (argc != 5)
    {
        std::fprintf(stderr, "usage: %s <test ECU> <scratch dir> <process helper> <part>\n", argv[0]);
        return 2;
    }
    const fs::path ecu = process::path_from_utf8(argv[1]);
    const fs::path scratch = process::path_from_utf8(argv[2]);
    const std::string part = argv[4];
    fs::create_directories(scratch);

    try
    {
        if (part == "real_grpc_rejects_external_ops_across_lifecycle_phases")
        {
            part_real_grpc_rejects_external_ops_across_lifecycle_phases(ecu, scratch);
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

} // namespace

int main(int argc, char** argv)
{
    vehicle_sil::test::FailureTrace capture("launch_scenario_peer_grpc", argc > 1 ? argv[argc - 1] : "unknown");
    return capture.finish(run_case(argc, argv));
}
