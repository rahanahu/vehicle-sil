// SPDX-License-Identifier: MIT
//
// End-to-end integration test for real-launch + real-gRPC ControlService::GetSnapshot
// late-join settling (compiled and registered strictly when VEHICLE_SIL_BUILD_CONTROL_SERVER=ON).
//
// usage: vehicle_sil_launch_late_join_grpc_test <test ECU executable> <scratch directory> <process helper> <part>
#include "launch_late_join_support.hpp"

#include "vehicle_sil/control/v1/control.grpc.pb.h"
#include <grpcpp/grpcpp.h>

namespace {

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::launch_late_join_test;
using vehicle_sil::control::v1::ControlService;
using vehicle_sil::control::v1::GetSnapshotReply;
using vehicle_sil::control::v1::GetSnapshotRequest;
using vehicle_sil::control::v1::PeerValues;

const PeerValues& find_pv(const GetSnapshotReply& rep, std::string_view peer)
{
    for (const auto& pv : rep.values())
    {
        if (pv.peer() == peer)
        {
            return pv;
        }
    }
    throw std::runtime_error("PeerValues missing for " + std::string(peer));
}

GetSnapshotReply call_get_snapshot(ControlService::Stub& stub, const std::vector<std::string>& peers,
                                   std::uint32_t settle_timeout_ms,
                                   std::chrono::milliseconds rpc_deadline = 45s,
                                   grpc::ClientContext* external_ctx = nullptr)
{
    grpc::ClientContext owned_ctx;
    grpc::ClientContext& ctx = external_ctx != nullptr ? *external_ctx : owned_ctx;
    if (external_ctx == nullptr)
    {
        ctx.set_deadline(std::chrono::system_clock::now() + scaled_timeout(rpc_deadline));
    }
    GetSnapshotRequest req;
    for (const auto& p : peers)
    {
        req.add_peers(p);
    }
    req.set_settle_timeout_ms(settle_timeout_ms);
    GetSnapshotReply rep;
    const grpc::Status st = stub.GetSnapshot(&ctx, req, &rep);
    require(st.ok(), "GetSnapshot RPC failed: " + st.error_message());
    return rep;
}

/// Calls GetSnapshot with a large settle_timeout_ms and asserts prompt completion strictly well
/// before settle_timeout_ms (proportionally scaled via scaled_timeout) so any hang deterministically fails.
GetSnapshotReply call_get_snapshot_prompt(ControlService::Stub& stub, const std::vector<std::string>& peers,
                                          std::uint32_t settle_timeout_ms,
                                          std::chrono::milliseconds max_elapsed, const std::string& label)
{
    const auto t0 = std::chrono::steady_clock::now();
    GetSnapshotReply rep = call_get_snapshot(stub, peers, settle_timeout_ms, 45s);
    const auto elapsed =
        std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() - t0);
    const auto limit = scaled_timeout(max_elapsed);
    require(elapsed < limit, label + ": GetSnapshot took " + std::to_string(elapsed.count()) + "ms (limit " +
                                 std::to_string(limit.count()) + "ms, settle_ms=" +
                                 std::to_string(settle_timeout_ms) + "ms)");
    return rep;
}

struct ControlAddrLatch
{
    std::mutex mu;
    std::condition_variable cv;
    std::string addr;

    void on_line(std::string_view line)
    {
        const std::string_view prefix = "[vehicle_sil_launch] control server at ";
        if (line.size() > prefix.size() && line.substr(0, prefix.size()) == prefix)
        {
            const std::lock_guard lock(mu);
            addr = std::string(line.substr(prefix.size()));
            if (const auto sp = addr.find(' '); sp != std::string::npos)
            {
                addr.resize(sp);
            }
            cv.notify_all();
        }
    }

    std::string wait()
    {
        std::unique_lock lock(mu);
        require(cv.wait_for(lock, scaled_timeout(20s), [&] { return !addr.empty(); }),
                "timed out waiting for control server address");
        return addr;
    }
};

/// RAII async GetSnapshot RPC task: cancels context, invokes optional gate-release cleanup,
/// and joins the worker thread on unwind so assertion failures never trigger std::terminate().
struct RpcTask
{
    std::string label;
    std::vector<std::string> peers;
    std::unique_ptr<grpc::ClientContext> ctx{std::make_unique<grpc::ClientContext>()};
    std::atomic<bool> done{false};
    std::promise<GetSnapshotReply> promise;
    std::future<GetSnapshotReply> future;
    std::function<void()> on_cleanup;
    std::thread thread;

    RpcTask(std::string l, std::vector<std::string> p, ControlService::Stub& stub, std::uint32_t settle_ms,
            std::function<void()> cleanup = {}) :
      label(std::move(l)),
      peers(std::move(p)),
      future(promise.get_future()),
      on_cleanup(std::move(cleanup))
    {
        ctx->set_deadline(std::chrono::system_clock::now() + scaled_timeout(45s));
        thread = std::thread([this, &stub, settle_ms] {
            try
            {
                GetSnapshotReply r = call_get_snapshot(stub, peers, settle_ms, 45s, ctx.get());
                done.store(true, std::memory_order_release);
                promise.set_value(std::move(r));
            }
            catch (...)
            {
                done.store(true, std::memory_order_release);
                promise.set_exception(std::current_exception());
            }
        });
    }

    RpcTask(const RpcTask&) = delete;
    RpcTask& operator=(const RpcTask&) = delete;

    void join()
    {
        if (thread.joinable())
        {
            thread.join();
        }
    }

    ~RpcTask() noexcept
    {
        if (thread.joinable())
        {
            if (on_cleanup)
            {
                try
                {
                    on_cleanup();
                }
                catch (...)
                {
                }
            }
            ctx->TryCancel();
            thread.join();
        }
    }
};

void wait_anchor_settled_at(ControlService::Stub& stub, std::int64_t expected_ms)
{
    const GetSnapshotReply rep =
        call_get_snapshot(stub, {"Anchor"}, static_cast<std::uint32_t>(scaled_timeout(10s).count()), 45s);
    require(rep.consistent() && rep.settled() && rep.time().now_ns() == expected_ms * 1'000'000,
            "Anchor did not settle at " + std::to_string(expected_ms) + "ms");
}

struct GrpcRunContext
{
    DriverContext& dctx;
    std::shared_ptr<control::Hub> hub;
    std::unique_ptr<ControlService::Stub> stub;
    const config::SimulationConfig& fixed_cfg;
    const std::map<std::string, config::ParticipantResult>& checked_results;
};

/// Shared control-server launch + pause-at-805ms setup used by all gRPC late-join scenarios.
template <typename BodyFn>
void run_grpc_scenario_at_805ms(const fs::path& sub, const std::string& label,
                                std::function<void()> on_cleanup, BodyFn&& body)
{
    const CheckedOccupants checked = check_sim_occupants(sub);
    launch::RunRequest asked = sim_of(sub, /*start_paused=*/true);
    asked.host.control.emplace().listen = "127.0.0.1:0";

    ControlAddrLatch addr_latch;
    run_file_with_driver(
        asked, label,
        [&](DriverContext& dctx) {
            const std::shared_ptr<control::Hub> h = dctx.hub_latch.wait();
            auto channel = grpc::CreateChannel(addr_latch.wait(), grpc::InsecureChannelCredentials());
            auto stub = ControlService::NewStub(channel);

            require(dctx.controls.time().wait_paused(scaled_timeout(30s)) == std::optional<SimTime>(SimTime{}),
                    label + ": initial hold at t=0");
            run_until_and_wait_paused(dctx.controls, 800, label + ": advance to 800ms");
            wait_anchor_settled_at(*stub, 800);
            step_and_wait_paused(dctx.controls, 5, 805, label + ": step to 805ms");
            wait_anchor_settled_at(*stub, 805);

            GrpcRunContext gctx{dctx, h, std::move(stub), checked.config, checked.results};
            body(gctx);
            dctx.stop();
        },
        /*expect_ok=*/true, [&](std::string_view line) { addr_latch.on_line(line); }, std::move(on_cleanup));
}

void real_grpc_get_snapshot_late_join_settling(const fs::path& ecu, const fs::path&, const fs::path& dir)
{
    // Large settle_ms so any hang on an unobserved/undetermined peer deterministically breaches
    // the proportionally scaled promptness limit (5s in 4A, 10s in 4C).
    const std::uint32_t settle_ms = static_cast<std::uint32_t>(scaled_timeout(30s).count());

    // ------------------------------------------------------------------------
    // 4A. drop-first-sample (seq=1 dropped, gate-at-ms 1005):
    //     805ms & 900ms -> settled=false promptly (< 5s scaled);
    //     905ms (seq=2 arrives) -> settled=true (first_step stays unobserved);
    //     1000ms -> settled=false promptly (no false Zero-origin hang);
    //     1005ms gated -> settled=false promptly; release -> seq=3 settles.
    // ------------------------------------------------------------------------
    {
        const TempDir sub_dir(dir, "grpc_drop_first_sample");
        const fs::path& sub = sub_dir.path;
        const fs::path mark805 = sub / "mark805.txt";
        const fs::path gate_in = sub / "gate1005.in";
        const fs::path gate_go = sub / "gate1005.go";

        write_file_atomic(sub / "Anchor.behaviour", "step-ms 5\nstep-variables\n");
        write_file_atomic(sub / "Late.behaviour",
                          "step-ms 100\nsample-ms 100\nstep-variables\ndrop-first-sample\nmark-at-ms 805 " +
                              process::shown_path(mark805) + "\ngate-at-ms 1005 " +
                              process::shown_path(gate_in) + " " + process::shown_path(gate_go) + "\n");
        write_sim_yaml(sub, ecu, {{"Anchor"}, {"Late", /*enabled=*/false}}, {}, /*time_step_ms=*/5);

        run_grpc_scenario_at_805ms(
            sub, "4A", [gate_go] { write_file_atomic(gate_go, "cleanup\n"); },
            [&](GrpcRunContext& g) {
                const auto occ = occupants_of(g.fixed_cfg, g.checked_results, {"Anchor"});
                start_registered_peer(g.dctx.controls, g.fixed_cfg, sub, "Late", occ, "4A");

                eventually([&] { return file_exists(mark805); }, "4A @805ms: Late executed dropped seq=1");
                {
                    const GetSnapshotReply rep =
                        call_get_snapshot_prompt(*g.stub, {"Late"}, settle_ms, 5s, "4A @805ms");
                    require(rep.consistent() && !rep.settled(),
                            "4A @805ms: must return settled=false (no false settled=true)");
                    require(!find_pv(rep, "Late").settled(), "4A @805ms: Late.settled must be false");
                    require(!connected_peer_of(*g.hub, "Late").first_step.has_value(),
                            "4A @805ms: first_step must stay unobserved");
                }

                run_until_and_wait_paused(g.dctx.controls, 900, "4A: advance to 900ms");
                wait_anchor_settled_at(*g.stub, 900);
                {
                    const GetSnapshotReply rep =
                        call_get_snapshot_prompt(*g.stub, {"Late"}, settle_ms, 5s, "4A @900ms");
                    require(rep.consistent() && !rep.settled(), "4A @900ms: must return settled=false immediately");
                    require(!find_pv(rep, "Late").settled(), "4A @900ms: Late.settled must be false");
                }

                step_and_wait_paused(g.dctx.controls, 5, 905, "4A: step to 905ms");
                wait_anchor_settled_at(*g.stub, 905);
                eventually(
                    [&] {
                        const auto snap = g.hub->latest("Late");
                        return snap && snap->time == SimTime{905ms};
                    },
                    "4A @905ms: seq=2 arrives in Hub");
                {
                    const GetSnapshotReply rep =
                        call_get_snapshot_prompt(*g.stub, {"Late"}, settle_ms, 5s, "4A @905ms");
                    require(rep.consistent() && rep.settled(), "4A @905ms: must return settled=true after seq=2");
                    const PeerValues& pv = find_pv(rep, "Late");
                    require(pv.settled() && pv.has_snapshot() && pv.snapshot().time_ns() == 905'000'000,
                            "4A @905ms: Late snapshot must be at 905ms and settled");
                    require(!connected_peer_of(*g.hub, "Late").first_step.has_value(),
                            "4A @905ms: first_step must remain unobserved after seq=2");
                }

                run_until_and_wait_paused(g.dctx.controls, 1000, "4A: advance to 1000ms");
                wait_anchor_settled_at(*g.stub, 1000);
                {
                    const GetSnapshotReply rep =
                        call_get_snapshot_prompt(*g.stub, {"Late"}, settle_ms, 5s, "4A @1000ms");
                    require(rep.consistent() && !rep.settled(),
                            "4A @1000ms: must return settled=false immediately (no false Zero-origin hang)");
                    require(!find_pv(rep, "Late").settled(), "4A @1000ms: Late.settled must be false");
                }

                step_and_wait_paused(g.dctx.controls, 5, 1005, "4A: step to 1005ms");
                eventually([&] { return file_exists(gate_in); }, "4A @1005ms: Late entered gate1005");
                wait_anchor_settled_at(*g.stub, 1005);
                {
                    const GetSnapshotReply rep =
                        call_get_snapshot_prompt(*g.stub, {"Late"}, settle_ms, 5s, "4A @1005ms gated");
                    require(rep.consistent() && !rep.settled(),
                            "4A @1005ms gated: must return settled=false immediately (no false settled=true)");
                    require(!find_pv(rep, "Late").settled(), "4A @1005ms gated: Late.settled must be false");
                }

                write_file_atomic(gate_go, "go\n");
                eventually(
                    [&] {
                        const auto snap = g.hub->latest("Late");
                        return snap && snap->time == SimTime{1005ms};
                    },
                    "4A @1005ms: seq=3 arrives after gate release");
                {
                    const GetSnapshotReply rep =
                        call_get_snapshot_prompt(*g.stub, {"Late"}, settle_ms, 5s, "4A @1005ms released");
                    require(rep.consistent() && rep.settled(), "4A @1005ms released: must settle at 1005ms");
                    const PeerValues& pv = find_pv(rep, "Late");
                    require(pv.settled() && pv.has_snapshot() && pv.snapshot().time_ns() == 1005'000'000,
                            "4A @1005ms released: Late snapshot must be at 1005ms");
                }
            });
    }

    // ------------------------------------------------------------------------
    // 4B. Observed happy control (no drop, gate-at-ms 905):
    //     805ms -> seq=1 observed (first_step == 805ms);
    //     900ms -> settled=true promptly (snapshot.time == 805ms);
    //     905ms gated -> GetSnapshot(settle) blocks until gate905.go -> settled=true, snapshot.time == 905ms.
    // ------------------------------------------------------------------------
    {
        const TempDir sub_dir(dir, "grpc_observed_happy");
        const fs::path& sub = sub_dir.path;
        const fs::path gate_in = sub / "gate905.in";
        const fs::path gate_go = sub / "gate905.go";

        write_file_atomic(sub / "Anchor.behaviour", "step-ms 5\nstep-variables\n");
        write_file_atomic(sub / "Late.behaviour",
                          "step-ms 100\nsample-ms 100\nstep-variables\ngate-at-ms 905 " +
                              process::shown_path(gate_in) + " " + process::shown_path(gate_go) + "\n");
        write_sim_yaml(sub, ecu, {{"Anchor"}, {"Late", /*enabled=*/false}}, {}, /*time_step_ms=*/5);

        const auto release_gate = [gate_go] { write_file_atomic(gate_go, "cleanup\n"); };
        run_grpc_scenario_at_805ms(sub, "4B", release_gate, [&](GrpcRunContext& g) {
            const auto occ = occupants_of(g.fixed_cfg, g.checked_results, {"Anchor"});
            start_registered_peer(g.dctx.controls, g.fixed_cfg, sub, "Late", occ, "4B");

            eventually(
                [&] {
                    const auto info = find_peer_info(*g.hub, "Late");
                    return info && info->first_step == std::optional<SimTime>(SimTime{805ms});
                },
                "4B @805ms: first_step == 805ms observed");
            {
                const GetSnapshotReply rep = call_get_snapshot_prompt(*g.stub, {"Late"}, settle_ms, 5s, "4B @805ms");
                require(rep.consistent() && rep.settled(), "4B @805ms: must settle");
                require(find_pv(rep, "Late").snapshot().time_ns() == 805'000'000,
                        "4B @805ms: snapshot time must be 805ms");
            }

            run_until_and_wait_paused(g.dctx.controls, 900, "4B: advance to 900ms");
            wait_anchor_settled_at(*g.stub, 900);
            {
                const GetSnapshotReply rep = call_get_snapshot_prompt(*g.stub, {"Late"}, settle_ms, 5s, "4B @900ms");
                require(rep.consistent() && rep.settled(), "4B @900ms: must settle immediately");
                const PeerValues& pv = find_pv(rep, "Late");
                require(pv.settled() && pv.has_snapshot() && pv.snapshot().time_ns() == 805'000'000,
                        "4B @900ms: snapshot.time must remain 805ms (no step at 900ms)");
            }

            step_and_wait_paused(g.dctx.controls, 5, 905, "4B: step to 905ms");
            eventually([&] { return file_exists(gate_in); }, "4B @905ms: Late entered gate905");
            wait_anchor_settled_at(*g.stub, 905);

            RpcTask caller("4B_gated", {"Late"}, *g.stub, settle_ms, release_gate);
            std::this_thread::sleep_for(150ms);
            require(!caller.done.load(std::memory_order_acquire),
                    "4B @905ms: GetSnapshot(settle) must block while observed Late is gated at 905ms");

            write_file_atomic(gate_go, "go\n");
            require(caller.future.wait_for(scaled_timeout(10s)) == std::future_status::ready,
                    "4B @905ms: GetSnapshot(settle) did not return promptly after gate905 release");
            const GetSnapshotReply rep = caller.future.get();
            caller.join();
            require(rep.consistent() && rep.settled(), "4B @905ms: must return settled=true after release");
            const PeerValues& pv = find_pv(rep, "Late");
            require(pv.settled() && pv.has_snapshot() && pv.snapshot().time_ns() == 905'000'000,
                    "4B @905ms: snapshot.time must be 905ms after release");
        });
    }

    // ------------------------------------------------------------------------
    // 4C. Mixed both orderings ({A_unknown, B_waiting}, {B_waiting, A_unknown},
    //     and whole-run {}): wait ONLY for B_waiting, exit promptly (< 10s scaled,
    //     strictly well before 30s scaled settle_ms) when ONLY B_waiting is
    //     released, overall settled=false, A_unknown.settled=false,
    //     B_waiting.settled=true, plus per-peer {B_waiting} -> settled=true.
    // ------------------------------------------------------------------------
    {
        const TempDir sub_dir(dir, "grpc_mixed_orderings");
        const fs::path& sub = sub_dir.path;
        const fs::path a_mark805 = sub / "a_mark805.txt";
        const fs::path a_in = sub / "a_gate905.in";
        const fs::path a_go = sub / "a_gate905.go";
        const fs::path b_in = sub / "b_gate905.in";
        const fs::path b_go = sub / "b_gate905.go";

        write_file_atomic(sub / "Anchor.behaviour", "step-ms 5\nstep-variables\n");
        write_file_atomic(sub / "A_unknown.behaviour",
                          "step-ms 100\nsample-ms 100\nstep-variables\ndrop-first-sample\nmark-at-ms 805 " +
                              process::shown_path(a_mark805) + "\ngate-at-ms 905 " +
                              process::shown_path(a_in) + " " + process::shown_path(a_go) + "\n");
        write_file_atomic(sub / "B_waiting.behaviour",
                          "step-ms 100\nsample-ms 100\nstep-variables\ngate-at-ms 905 " +
                              process::shown_path(b_in) + " " + process::shown_path(b_go) + "\n");
        write_sim_yaml(sub, ecu,
                       {{"Anchor"}, {"A_unknown", /*enabled=*/false}, {"B_waiting", /*enabled=*/false}}, {},
                       /*time_step_ms=*/5);

        const auto release_both = [a_go, b_go] {
            write_file_atomic(b_go, "cleanup\n");
            write_file_atomic(a_go, "cleanup\n");
        };
        run_grpc_scenario_at_805ms(sub, "4C", release_both, [&](GrpcRunContext& g) {
            std::map<std::string, config::ParticipantResult> res_map = g.checked_results;
            start_registered_peer(g.dctx.controls, g.fixed_cfg, sub, "A_unknown",
                                  occupants_of(g.fixed_cfg, res_map, {"Anchor"}), "4C", {}, &res_map);
            start_registered_peer(g.dctx.controls, g.fixed_cfg, sub, "B_waiting",
                                  occupants_of(g.fixed_cfg, res_map, {"Anchor", "A_unknown"}), "4C", {}, &res_map);

            eventually([&] { return file_exists(a_mark805); }, "4C @805ms: A_unknown executed dropped seq=1");
            eventually(
                [&] {
                    const auto info = find_peer_info(*g.hub, "B_waiting");
                    return info && info->first_step == std::optional<SimTime>(SimTime{805ms});
                },
                "4C @805ms: B_waiting observed first_step=805ms");
            require(!connected_peer_of(*g.hub, "A_unknown").first_step.has_value(),
                    "4C @805ms: A_unknown first_step must remain unobserved");

            run_until_and_wait_paused(g.dctx.controls, 905, "4C: advance to 905ms");
            eventually([&] { return file_exists(a_in) && file_exists(b_in); },
                       "4C @905ms: both A_unknown and B_waiting entered gate905");
            wait_anchor_settled_at(*g.stub, 905);

            std::vector<std::unique_ptr<RpcTask>> tasks;
            tasks.push_back(std::make_unique<RpcTask>(
                "A_then_B", std::vector<std::string>{"A_unknown", "B_waiting"}, *g.stub, settle_ms, release_both));
            tasks.push_back(std::make_unique<RpcTask>(
                "B_then_A", std::vector<std::string>{"B_waiting", "A_unknown"}, *g.stub, settle_ms, release_both));
            tasks.push_back(std::make_unique<RpcTask>(
                "whole_run", std::vector<std::string>{}, *g.stub, settle_ms, release_both));

            // All 3 RPCs must wait while B_waiting is gated.
            std::this_thread::sleep_for(150ms);
            for (const auto& t : tasks)
            {
                require(!t->done.load(std::memory_order_acquire),
                        "4C: RPC " + t->label + " returned before B_waiting was released");
            }

            // Release ONLY B_waiting (keep A_unknown gated). All 3 must return promptly well before settle_ms.
            const auto prompt_limit = scaled_timeout(10s);
            const auto prompt_deadline = std::chrono::steady_clock::now() + prompt_limit;
            write_file_atomic(b_go, "go\n");
            for (auto& t : tasks)
            {
                require(t->future.wait_until(prompt_deadline) == std::future_status::ready,
                        "4C: RPC " + t->label + " hung after releasing B_waiting (limit " +
                            std::to_string(prompt_limit.count()) + "ms, settle_ms=" + std::to_string(settle_ms) +
                            "ms)");
                const GetSnapshotReply rep = t->future.get();
                t->join();
                require(rep.consistent(), "4C " + t->label + ": expected consistent=true");
                require(!rep.settled(),
                        "4C " + t->label + ": overall settled must be false while A_unknown undetermined");
                require(!find_pv(rep, "A_unknown").settled(), "4C " + t->label + ": A_unknown.settled must be false");
                const PeerValues& pb = find_pv(rep, "B_waiting");
                require(pb.settled() && pb.has_snapshot() && pb.snapshot().time_ns() == 905'000'000,
                        "4C " + t->label + ": B_waiting must be settled at 905ms");
            }

            {
                const GetSnapshotReply rep =
                    call_get_snapshot_prompt(*g.stub, {"B_waiting"}, settle_ms, 5s, "4C per-peer B_waiting");
                require(rep.consistent() && rep.settled(), "4C per-peer B_waiting must return settled=true");
                require(find_pv(rep, "B_waiting").settled(), "4C per-peer B_waiting.settled must be true");
            }

            write_file_atomic(a_go, "go\n");
            eventually(
                [&] {
                    const auto snap = g.hub->latest("A_unknown");
                    return snap && snap->time == SimTime{905ms};
                },
                "4C: A_unknown completes 905ms step after release");
        });
    }
}

} // namespace

int main(int argc, char** argv)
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
        if (part == "real_grpc_get_snapshot_late_join_settling")
        {
            real_grpc_get_snapshot_late_join_settling(ecu, helper, scratch);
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
