// SPDX-License-Identifier: MIT
//
// End-to-end integration test for real-launch + real-gRPC ControlService::GetSnapshot
// late-join settling (compiled and registered strictly when VEHICLE_SIL_BUILD_CONTROL_SERVER=ON).
//
// usage: vehicle_sil_launch_late_join_grpc_test <test ECU executable> <scratch directory> <process helper> <part>
#include "failure_trace.hpp"
#include "launch_late_join_support.hpp"

#include "vehicle_sil/control/v1/control.grpc.pb.h"
#include "vehicle_sil/control_grpc/server.hpp"
#include <grpcpp/grpcpp.h>

namespace {

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::launch_late_join_test;
using vehicle_sil::control::v1::ControlService;
using vehicle_sil::control::v1::ForgetPeerReply;
using vehicle_sil::control::v1::ForgetPeerRequest;
using vehicle_sil::control::v1::GetSnapshotReply;
using vehicle_sil::control::v1::GetSnapshotRequest;
using vehicle_sil::control::v1::ListPeersReply;
using vehicle_sil::control::v1::ListPeersRequest;
using vehicle_sil::control::v1::PeerInfo;
using vehicle_sil::control::v1::PeerValues;
using vehicle_sil::control::v1::PingReply;
using vehicle_sil::control::v1::PingRequest;
using vehicle_sil::control::v1::StartPeerReply;
using vehicle_sil::control::v1::StartPeerRequest;
using vehicle_sil::control::v1::StopPeerReply;
using vehicle_sil::control::v1::StopPeerRequest;
using vehicle_sil::control::v1::StopRequest;
using vehicle_sil::control::v1::TargetStatus;
using vehicle_sil::control::v1::TimeState;
using vehicle_sil::control::v1::WriteReply;
using vehicle_sil::control::v1::WriteRequest;

std::string trailing_reason(const grpc::ClientContext& ctx)
{
    const auto& trailing = ctx.GetServerTrailingMetadata();
    const auto it = trailing.find(control_grpc::kRefusalReasonKey);
    return it == trailing.end() ? std::string() : std::string(it->second.data(), it->second.size());
}

void prepare_client_ctx(grpc::ClientContext& ctx, std::chrono::milliseconds deadline = 45s,
                        const std::string& token = {})
{
    ctx.set_deadline(std::chrono::system_clock::now() + scaled_timeout(deadline));
    if (!token.empty())
    {
        ctx.AddMetadata("authorization", "Bearer " + token);
    }
}

struct GrpcCallStatus
{
    grpc::Status status;
    std::string reason;
};

PingReply call_ping(ControlService::Stub& stub, const std::string& token = {})
{
    grpc::ClientContext ctx;
    prepare_client_ctx(ctx, 20s, token);
    PingRequest req;
    req.set_text("hello");
    PingReply rep;
    const grpc::Status st = stub.Ping(&ctx, req, &rep);
    require(st.ok(), "Ping RPC failed: " + st.error_message());
    return rep;
}

bool has_feature(const PingReply& rep, std::string_view feature)
{
    return std::find(rep.features().begin(), rep.features().end(), feature) != rep.features().end();
}

ListPeersReply call_list_peers(ControlService::Stub& stub, const std::string& token = {})
{
    grpc::ClientContext ctx;
    prepare_client_ctx(ctx, 20s, token);
    ListPeersReply rep;
    const grpc::Status st = stub.ListPeers(&ctx, ListPeersRequest{}, &rep);
    require(st.ok(), "ListPeers RPC failed: " + st.error_message());
    return rep;
}

std::optional<PeerInfo> find_peer_in_list(const ListPeersReply& rep, std::string_view peer)
{
    for (const auto& p : rep.peers())
    {
        if (p.participant() == peer)
        {
            return p;
        }
    }
    return std::nullopt;
}

struct StartPeerCallResult
{
    grpc::Status status;
    std::string reason;
    StartPeerReply reply;
};

StartPeerCallResult call_start_peer(ControlService::Stub& stub, const std::string& peer,
                                    const std::vector<control::Write>& initial_inputs = {},
                                    std::uint32_t timeout_ms = 0, const std::string& token = {},
                                    grpc::ClientContext* external_ctx = nullptr)
{
    grpc::ClientContext owned_ctx;
    grpc::ClientContext& ctx = external_ctx != nullptr ? *external_ctx : owned_ctx;
    if (external_ctx == nullptr)
    {
        prepare_client_ctx(ctx, 60s, token);
    }
    StartPeerRequest req;
    req.set_peer(peer);
    for (const auto& w : initial_inputs)
    {
        auto* in = req.add_initial_inputs();
        in->set_name(w.name);
        if (const auto* b = std::get_if<bool>(&w.value))
        {
            in->mutable_value()->set_b(*b);
        }
        else if (const auto* i = std::get_if<std::int64_t>(&w.value))
        {
            in->mutable_value()->set_i(*i);
        }
        else if (const auto* d = std::get_if<double>(&w.value))
        {
            in->mutable_value()->set_d(*d);
        }
    }
    req.set_timeout_ms(timeout_ms);
    StartPeerCallResult out;
    out.status = stub.StartPeer(&ctx, req, &out.reply);
    out.reason = trailing_reason(ctx);
    return out;
}

struct StopPeerCallResult
{
    grpc::Status status;
    std::string reason;
    StopPeerReply reply;
};

StopPeerCallResult call_stop_peer(ControlService::Stub& stub, const std::string& peer, std::uint64_t connection_id,
                                  const std::string& incarnation, std::uint32_t timeout_ms = 0,
                                  const std::string& token = {})
{
    grpc::ClientContext ctx;
    prepare_client_ctx(ctx, 60s, token);
    StopPeerRequest req;
    auto* target = req.mutable_target();
    target->set_peer(peer);
    target->set_connection_id(connection_id);
    if (!incarnation.empty())
    {
        target->set_incarnation(incarnation);
    }
    req.set_timeout_ms(timeout_ms);
    StopPeerCallResult out;
    out.status = stub.StopPeer(&ctx, req, &out.reply);
    out.reason = trailing_reason(ctx);
    return out;
}

struct WriteBoundCallResult
{
    grpc::Status status;
    std::string reason;
    WriteReply reply;
};

WriteBoundCallResult call_write_bound_int(ControlService::Stub& stub, const std::string& peer,
                                          const std::string& var_name, std::int64_t value,
                                          std::uint64_t connection_id, const std::string& incarnation,
                                          const std::string& token = {})
{
    grpc::ClientContext ctx;
    prepare_client_ctx(ctx, 20s, token);
    WriteRequest req;
    auto* pw = req.add_writes();
    pw->set_peer(peer);
    pw->set_name(var_name);
    pw->mutable_value()->set_i(value);
    auto* t = req.add_targets();
    t->set_peer(peer);
    t->set_connection_id(connection_id);
    t->set_incarnation(incarnation);
    WriteBoundCallResult out;
    out.status = stub.WriteBound(&ctx, req, &out.reply);
    out.reason = trailing_reason(ctx);
    return out;
}

GrpcCallStatus call_forget_peer(ControlService::Stub& stub, const std::string& peer, const std::string& token = {})
{
    grpc::ClientContext ctx;
    prepare_client_ctx(ctx, 20s, token);
    ForgetPeerRequest req;
    req.set_peer(peer);
    ForgetPeerReply rep;
    const grpc::Status st = stub.ForgetPeer(&ctx, req, &rep);
    return GrpcCallStatus{st, trailing_reason(ctx)};
}

GrpcCallStatus call_global_stop(ControlService::Stub& stub, const std::string& reason_text = "test stop",
                                const std::string& token = {})
{
    grpc::ClientContext ctx;
    prepare_client_ctx(ctx, 20s, token);
    StopRequest req;
    req.set_reason(reason_text);
    TimeState rep;
    const grpc::Status st = stub.Stop(&ctx, req, &rep);
    return GrpcCallStatus{st, trailing_reason(ctx)};
}

std::pair<grpc::Status, GetSnapshotReply> call_get_snapshot_status(ControlService::Stub& stub,
                                                                   const std::vector<std::string>& peers,
                                                                   std::uint32_t settle_timeout_ms,
                                                                   std::chrono::milliseconds rpc_deadline = 45s,
                                                                   const std::string& token = {})
{
    grpc::ClientContext ctx;
    prepare_client_ctx(ctx, rpc_deadline, token);
    GetSnapshotRequest req;
    for (const auto& p : peers)
    {
        req.add_peers(p);
    }
    req.set_settle_timeout_ms(settle_timeout_ms);
    GetSnapshotReply rep;
    const grpc::Status st = stub.GetSnapshot(&ctx, req, &rep);
    return {st, std::move(rep)};
}

control::Snapshot make_default_snapshot(const std::vector<control::VariableInfo>& schema, SimTime at,
                                        std::uint64_t seq)
{
    control::Snapshot snap;
    snap.time = at;
    snap.sequence = seq;
    snap.values.reserve(schema.size());
    for (const auto& v : schema)
    {
        switch (v.type)
        {
        case control::ValueType::Bool:
            snap.values.emplace_back(false);
            break;
        case control::ValueType::Integer:
        case control::ValueType::Enum:
            snap.values.emplace_back(std::int64_t{0});
            break;
        case control::ValueType::Real:
            snap.values.emplace_back(0.0);
            break;
        }
    }
    return snap;
}

struct NoopAgentLink final : control::AgentLink
{
    bool send(const control::Command&) override { return true; }
    void close() override {}
};

/// RAII async StartPeer RPC task for exercising concurrent global Stop / shutdown behavior.
struct AsyncStartPeerTask
{
    std::unique_ptr<grpc::ClientContext> ctx{std::make_unique<grpc::ClientContext>()};
    std::atomic<bool> done{false};
    std::promise<StartPeerCallResult> promise;
    std::future<StartPeerCallResult> future;
    std::function<void()> on_cleanup;
    std::thread thread;

    AsyncStartPeerTask(ControlService::Stub& stub, std::string peer, std::uint32_t timeout_ms, std::string token,
                       std::function<void()> cleanup = {}) :
      future(promise.get_future()),
      on_cleanup(std::move(cleanup))
    {
        prepare_client_ctx(*ctx, 60s, token);
        thread = std::thread([this, &stub, peer = std::move(peer), timeout_ms, token = std::move(token)] {
            try
            {
                StartPeerCallResult r = call_start_peer(stub, peer, {}, timeout_ms, token, ctx.get());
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

    AsyncStartPeerTask(const AsyncStartPeerTask&) = delete;
    AsyncStartPeerTask& operator=(const AsyncStartPeerTask&) = delete;

    void join()
    {
        if (thread.joinable())
        {
            thread.join();
        }
    }

    ~AsyncStartPeerTask() noexcept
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

constexpr const char* kViewerToken = "viewer-token-0123456789";
constexpr const char* kOperatorToken = "operator-token-0123456789";
constexpr const char* kAdminToken = "admin-token-0123456789";

fs::path write_credentials_file(const fs::path& dir)
{
    const fs::path creds = dir / "control_credentials.txt";
    write_file_atomic(creds, std::string("viewer viewer-user ") + kViewerToken + "\n" +
                                 "operator operator-user " + kOperatorToken + "\n" +
                                 "admin admin-user " + kAdminToken + "\n");
    return creds;
}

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

void real_grpc_reconnect_restart_and_ab_add(const fs::path& ecu, const fs::path&, const fs::path& dir)
{
    const std::uint32_t settle_ms = static_cast<std::uint32_t>(scaled_timeout(30s).count());
    std::error_code ec;

    // ------------------------------------------------------------------------
    // Reconnect. Same-incarnation reconnect:
    //     Real gRPC StartPeer("Late") at 805ms -> observe first_step == 805ms ->
    //     same-incarnation reconnect on Hub (same incarnation, new connection_id) ->
    //     ListPeers reflects new connection_id, first_step preserved ->
    //     old connection_id StopPeer rejected (FAILED_PRECONDITION + connection-mismatch) ->
    //     real gRPC GetSnapshot consistent across 805/900/905/1000/1005ms ->
    //     new connection_id StopPeer succeeds and reaps PID.
    // ------------------------------------------------------------------------
    {
        const TempDir sub_dir(dir, "grpc_same_incarnation_reconnect");
        const fs::path& sub = sub_dir.path;
        write_file_atomic(sub / "Anchor.behaviour", "step-ms 5\nstep-variables\n");
        write_file_atomic(sub / "Late.behaviour", "pid\nstep-ms 100\nsample-ms 100\nstep-variables\n");
        write_sim_yaml(sub, ecu, {{"Anchor"}, {"Late", /*enabled=*/false}}, {}, /*time_step_ms=*/5);

        run_grpc_scenario_at_805ms(sub, "reconnect", {}, [&](GrpcRunContext& g) {
            const PingReply ping = call_ping(*g.stub);
            require(has_feature(ping, "bound-write-v1") && has_feature(ping, "peer-control-v1"),
                    "reconnect: Ping must advertise bound-write-v1 and peer-control-v1");

            const StartPeerCallResult started = call_start_peer(*g.stub, "Late");
            require(started.status.ok(), "reconnect: StartPeer(Late) failed: " + started.status.error_message());
            const std::uint64_t c1 = started.reply.connection_id();
            const std::string inc1 = started.reply.incarnation();
            require(started.reply.peer() == "Late" && c1 != 0 && !inc1.empty(), "reconnect: invalid StartPeer reply");
            const long late_pid = read_pid_file(sub / "Late.pid");
            require(process_alive(late_pid), "reconnect: Late PID must be alive");

            eventually(
                [&] {
                    const auto info = find_peer_info(*g.hub, "Late");
                    return info && info->connected && info->first_step == std::optional<SimTime>(SimTime{805ms});
                },
                "reconnect @805ms: Late observed first_step=805ms");
            const control::PeerInfo pre_reconn = connected_peer_of(*g.hub, "Late");
            require(pre_reconn.connection_id == c1 && pre_reconn.incarnation == inc1,
                    "reconnect: Hub connection must match StartPeer reply");

            {
                const GetSnapshotReply rep = call_get_snapshot_prompt(*g.stub, {"Late"}, settle_ms, 5s, "reconnect pre-reconn");
                require(rep.consistent() && rep.settled(), "reconnect pre-reconn: must settle at 805ms");
                const PeerValues& pv = find_pv(rep, "Late");
                require(pv.connection_id() == c1 && pv.incarnation() == inc1 && pv.snapshot().time_ns() == 805'000'000,
                        "reconnect pre-reconn: unexpected PeerValues");
            }

            // Simulate same-incarnation reconnect on the live Hub.
            control::PeerHello reconn;
            reconn.participant = "Late";
            reconn.incarnation = inc1;
            reconn.schema = pre_reconn.schema;
            reconn.max_pending = 8;
            reconn.virtual_time = true;
            reconn.step = 100ms;
            reconn.sample_period = 100ms;
            g.hub->agent_disconnected(c1);
            const control::ConnectionId c2 = g.hub->agent_connected(reconn, std::make_shared<NoopAgentLink>());
            require(c2 > c1, "reconnect: same-incarnation reconnect must allocate new connection_id > c1");

            const control::PeerInfo post_reconn = connected_peer_of(*g.hub, "Late");
            require(post_reconn.connection_id == c2 && post_reconn.incarnation == inc1,
                    "reconnect: post-reconnect Hub identity mismatch");
            require(post_reconn.first_step == std::optional<SimTime>(SimTime{805ms}),
                    "reconnect: same-incarnation reconnect must preserve first_step=805ms");
            {
                const auto lp = find_peer_in_list(call_list_peers(*g.stub), "Late");
                require(lp && lp->connected() && lp->connection_id() == c2 && lp->incarnation() == inc1,
                        "reconnect: ListPeers must reflect new connection_id and preserved incarnation");
            }

            // Old connection_id StopPeer must be rejected with FAILED_PRECONDITION + connection-mismatch.
            {
                const StopPeerCallResult stale = call_stop_peer(*g.stub, "Late", c1, inc1);
                require(stale.status.error_code() == grpc::StatusCode::FAILED_PRECONDITION &&
                            stale.reason == "connection-mismatch",
                        "reconnect: stale StopPeer must reject with FAILED_PRECONDITION/connection-mismatch, got code=" +
                            std::to_string(static_cast<int>(stale.status.error_code())) + " reason=" + stale.reason);
                require(process_alive(late_pid), "reconnect: stale StopPeer must leave Late alive");
            }

            // 805ms: preserved first_step=805ms schedules sample at 805ms -> waits until sample on c2 arrives.
            {
                const auto [short_st, short_rep] = call_get_snapshot_status(*g.stub, {"Late"}, 150, 15s);
                require(short_st.error_code() == grpc::StatusCode::DEADLINE_EXCEEDED,
                        "reconnect @805ms: GetSnapshot(150ms) must wait on preserved 805ms grid and return DEADLINE_EXCEEDED");

                RpcTask waiter("reconnect_805", {"Late"}, *g.stub, settle_ms);
                const auto [probe_st, probe_rep] = call_get_snapshot_status(*g.stub, {"Late"}, 0, 15s);
                require(probe_st.ok() && !probe_rep.settled() && !waiter.done.load(std::memory_order_acquire),
                        "reconnect @805ms: waiter must remain blocked before c2 sample arrives");

                g.hub->agent_values(c2, make_default_snapshot(pre_reconn.schema, SimTime{805ms}, 2));
                require(waiter.future.wait_for(scaled_timeout(10s)) == std::future_status::ready,
                        "reconnect @805ms: GetSnapshot did not unblock after c2 sample");
                const GetSnapshotReply rep = waiter.future.get();
                waiter.join();
                const PeerValues& pv = find_pv(rep, "Late");
                require(rep.consistent() && rep.settled() && pv.settled() && pv.connection_id() == c2 &&
                            pv.incarnation() == inc1 && pv.snapshot().time_ns() == 805'000'000,
                        "reconnect @805ms: settled snapshot must reflect c2 at 805ms");
            }

            // 900ms: off-grid relative to preserved 805ms -> settles immediately with 805ms snapshot.
            run_until_and_wait_paused(g.dctx.controls, 900, "reconnect: advance to 900ms");
            wait_anchor_settled_at(*g.stub, 900);
            {
                const GetSnapshotReply rep = call_get_snapshot_prompt(*g.stub, {"Late"}, settle_ms, 5s, "reconnect @900ms");
                const PeerValues& pv = find_pv(rep, "Late");
                require(rep.consistent() && rep.settled() && pv.settled() && pv.connection_id() == c2 &&
                            pv.snapshot().time_ns() == 805'000'000,
                        "reconnect @900ms: off-grid must settle immediately with 805ms snapshot");
            }

            // 905ms: on preserved 805+100k grid -> waits for c2 sample at 905ms.
            step_and_wait_paused(g.dctx.controls, 5, 905, "reconnect: step to 905ms");
            wait_anchor_settled_at(*g.stub, 905);
            {
                const auto [short_st, short_rep] = call_get_snapshot_status(*g.stub, {"Late"}, 150, 15s);
                require(short_st.error_code() == grpc::StatusCode::DEADLINE_EXCEEDED,
                        "reconnect @905ms: must wait on preserved 905ms grid");
                RpcTask waiter("reconnect_905", {"Late"}, *g.stub, settle_ms);
                const auto [probe_st, probe_rep] = call_get_snapshot_status(*g.stub, {"Late"}, 0, 15s);
                require(probe_st.ok() && !probe_rep.settled() && !waiter.done.load(std::memory_order_acquire),
                        "reconnect @905ms: waiter must block until c2 sample at 905ms");
                g.hub->agent_values(c2, make_default_snapshot(pre_reconn.schema, SimTime{905ms}, 3));
                require(waiter.future.wait_for(scaled_timeout(10s)) == std::future_status::ready,
                        "reconnect @905ms: GetSnapshot did not unblock after 905ms sample");
                const GetSnapshotReply rep = waiter.future.get();
                waiter.join();
                const PeerValues& pv = find_pv(rep, "Late");
                require(rep.consistent() && rep.settled() && pv.settled() && pv.connection_id() == c2 &&
                            pv.snapshot().time_ns() == 905'000'000,
                        "reconnect @905ms: settled snapshot must be at 905ms");
            }

            // 1000ms: off-grid -> settles immediately with 905ms snapshot.
            run_until_and_wait_paused(g.dctx.controls, 1000, "reconnect: advance to 1000ms");
            wait_anchor_settled_at(*g.stub, 1000);
            {
                const GetSnapshotReply rep = call_get_snapshot_prompt(*g.stub, {"Late"}, settle_ms, 5s, "reconnect @1000ms");
                const PeerValues& pv = find_pv(rep, "Late");
                require(rep.consistent() && rep.settled() && pv.settled() && pv.connection_id() == c2 &&
                            pv.snapshot().time_ns() == 905'000'000,
                        "reconnect @1000ms: off-grid must settle immediately with 905ms snapshot");
            }

            // 1005ms: on preserved 805+100k grid -> waits for c2 sample at 1005ms.
            step_and_wait_paused(g.dctx.controls, 5, 1005, "reconnect: step to 1005ms");
            wait_anchor_settled_at(*g.stub, 1005);
            {
                const auto [short_st, short_rep] = call_get_snapshot_status(*g.stub, {"Late"}, 150, 15s);
                require(short_st.error_code() == grpc::StatusCode::DEADLINE_EXCEEDED,
                        "reconnect @1005ms: must wait on preserved 1005ms grid");
                RpcTask waiter("reconnect_1005", {"Late"}, *g.stub, settle_ms);
                const auto [probe_st, probe_rep] = call_get_snapshot_status(*g.stub, {"Late"}, 0, 15s);
                require(probe_st.ok() && !probe_rep.settled() && !waiter.done.load(std::memory_order_acquire),
                        "reconnect @1005ms: waiter must block until c2 sample at 1005ms");
                g.hub->agent_values(c2, make_default_snapshot(pre_reconn.schema, SimTime{1005ms}, 4));
                require(waiter.future.wait_for(scaled_timeout(10s)) == std::future_status::ready,
                        "reconnect @1005ms: GetSnapshot did not unblock after 1005ms sample");
                const GetSnapshotReply rep = waiter.future.get();
                waiter.join();
                const PeerValues& pv = find_pv(rep, "Late");
                require(rep.consistent() && rep.settled() && pv.settled() && pv.connection_id() == c2 &&
                            pv.snapshot().time_ns() == 1005'000'000,
                        "reconnect @1005ms: settled snapshot must be at 1005ms");
            }

            // New connection_id StopPeer succeeds, stops the real Late process, and completes once
            // the synthetic reconnected link c2 disconnects upon process exit.
            {
                auto stop_fut = std::async(std::launch::async, [&] { return call_stop_peer(*g.stub, "Late", c2, inc1); });
                eventually([&] { return !process_alive(late_pid); }, "reconnect: OS reap of Late after StopPeer(c2)");
                g.hub->agent_disconnected(c2);
                require(stop_fut.wait_for(scaled_timeout(20s)) == std::future_status::ready,
                        "reconnect: StopPeer(c2) did not complete after process exit and c2 disconnect");
                const StopPeerCallResult stopped = stop_fut.get();
                require(stopped.status.ok() && stopped.reply.peer() == "Late" &&
                            stopped.reply.connection_id() == c2 && stopped.reply.incarnation() == inc1 &&
                            !stopped.reply.forced(),
                        "reconnect: StopPeer with new c2 failed: " + stopped.status.error_message());
            }
        });
    }

    // ------------------------------------------------------------------------
    // Restart-unobserved. Same-name restart (new incarnation) with dropped seq=1:
    //      StopPeer(old) -> StartPeer(Late) -> new conn/inc/PID ->
    //      unobserved seq=1 does NOT fall back to 0-origin (805/900/1000/1005ms
    //      promptly return settled=false), stale WriteBound & StopPeer rejected,
    //      905/1005ms settle after sample arrival while first_step stays unobserved.
    // ------------------------------------------------------------------------
    {
        const TempDir sub_dir(dir, "grpc_restart_unobserved");
        const fs::path& sub = sub_dir.path;
        const fs::path mark805 = sub / "mark805.txt";
        const fs::path gate1005_in = sub / "gate1005.in";
        const fs::path gate1005_go = sub / "gate1005.go";

        write_file_atomic(sub / "Anchor.behaviour", "step-ms 5\nstep-variables\n");
        write_file_atomic(sub / "Late.behaviour", "pid\nstep-ms 100\nsample-ms 100\nstep-variables\nrange-variables\n");
        write_sim_yaml(sub, ecu, {{"Anchor"}, {"Late"}}, {}, /*time_step_ms=*/5);

        run_grpc_scenario_at_805ms(
            sub, "restart-unobserved", [gate1005_go] { write_file_atomic(gate1005_go, "cleanup\n"); },
            [&](GrpcRunContext& g) {
                const control::PeerInfo old_late = connected_peer_of(*g.hub, "Late");
                const long old_pid = read_pid_file(sub / "Late.pid");
                require(old_late.first_step == std::optional<SimTime>(SimTime{}),
                        "restart-unobserved: initial Late started at t=0 must have first_step=0");

                const StopPeerCallResult stop_old =
                    call_stop_peer(*g.stub, "Late", old_late.connection_id, old_late.incarnation);
                require(stop_old.status.ok() && !stop_old.reply.forced(),
                        "restart-unobserved: StopPeer(old Late) failed: " + stop_old.status.error_message());
                eventually([&] { return !process_alive(old_pid); }, "restart-unobserved: OS reap of old Late");
                fs::remove(sub / "Late.pid", ec);

                write_file_atomic(sub / "Late.behaviour",
                                  "pid\nstep-ms 100\nsample-ms 100\nstep-variables\nrange-variables\n"
                                  "drop-first-sample\nmark-at-ms 805 " +
                                      process::shown_path(mark805) + "\ngate-at-ms 1005 " +
                                      process::shown_path(gate1005_in) + " " + process::shown_path(gate1005_go) + "\n");

                const StartPeerCallResult restarted = call_start_peer(*g.stub, "Late");
                require(restarted.status.ok(), "restart-unobserved: StartPeer restart failed: " + restarted.status.error_message());
                const std::uint64_t new_conn = restarted.reply.connection_id();
                const std::string new_inc = restarted.reply.incarnation();
                const long new_pid = read_pid_file(sub / "Late.pid");
                require(new_conn > old_late.connection_id && new_inc != old_late.incarnation && new_pid != old_pid,
                        "restart-unobserved: restarted Late must have new connection_id, incarnation, and PID");

                eventually([&] { return file_exists(mark805); }, "restart-unobserved @805ms: restarted Late executed dropped seq=1");
                {
                    const GetSnapshotReply rep =
                        call_get_snapshot_prompt(*g.stub, {"Late"}, settle_ms, 5s, "restart-unobserved @805ms");
                    const PeerValues& pv = find_pv(rep, "Late");
                    require(rep.consistent() && !rep.settled() && !pv.settled() && pv.connection_id() == new_conn &&
                                pv.incarnation() == new_inc,
                            "restart-unobserved @805ms: unobserved restarted Late must return settled=false promptly");
                    require(!connected_peer_of(*g.hub, "Late").first_step.has_value(),
                            "restart-unobserved @805ms: new incarnation first_step must remain unobserved");
                }

                // Stale WriteBound AND stale StopPeer targeting old (old_conn, old_inc) must both be rejected.
                {
                    const WriteBoundCallResult stale_w =
                        call_write_bound_int(*g.stub, "Late", "u", 99, old_late.connection_id, old_late.incarnation);
                    require(stale_w.status.ok() && stale_w.reply.has_operation() &&
                                stale_w.reply.operation().targets_size() == 1 &&
                                stale_w.reply.operation().targets(0).status() == TargetStatus::TARGET_STATUS_INVALID &&
                                stale_w.reply.operation().targets(0).applied_writes() == 0,
                            "restart-unobserved: stale WriteBound must settle TARGET_STATUS_INVALID with 0 applied writes");

                    const StopPeerCallResult stale_s =
                        call_stop_peer(*g.stub, "Late", old_late.connection_id, old_late.incarnation);
                    require(stale_s.status.error_code() == grpc::StatusCode::FAILED_PRECONDITION &&
                                stale_s.reason == "connection-mismatch",
                            "restart-unobserved: stale StopPeer must reject with FAILED_PRECONDITION/connection-mismatch");
                    require(process_alive(new_pid), "restart-unobserved: stale rejections must leave restarted Late alive");
                }

                // 900ms: must return settled=false promptly (no false 0-origin hang).
                run_until_and_wait_paused(g.dctx.controls, 900, "restart-unobserved: advance to 900ms");
                wait_anchor_settled_at(*g.stub, 900);
                {
                    const GetSnapshotReply rep =
                        call_get_snapshot_prompt(*g.stub, {"Late"}, settle_ms, 5s, "restart-unobserved @900ms");
                    require(rep.consistent() && !rep.settled() && !find_pv(rep, "Late").settled(),
                            "restart-unobserved @900ms: unobserved restarted Late must return settled=false promptly");
                }

                // 905ms: seq=2 arrives -> settled=true, stale write did not mutate u.
                step_and_wait_paused(g.dctx.controls, 5, 905, "restart-unobserved: step to 905ms");
                wait_anchor_settled_at(*g.stub, 905);
                eventually(
                    [&] {
                        const auto snap = g.hub->latest("Late");
                        return snap && snap->time == SimTime{905ms};
                    },
                    "restart-unobserved @905ms: seq=2 arrives");
                {
                    const GetSnapshotReply rep =
                        call_get_snapshot_prompt(*g.stub, {"Late"}, settle_ms, 5s, "restart-unobserved @905ms");
                    const PeerValues& pv = find_pv(rep, "Late");
                    require(rep.consistent() && rep.settled() && pv.settled() && pv.snapshot().time_ns() == 905'000'000,
                            "restart-unobserved @905ms: must settle after seq=2");
                    require(!connected_peer_of(*g.hub, "Late").first_step.has_value(),
                            "restart-unobserved @905ms: first_step must remain unobserved after seq=2");
                    require(int_value_of(*g.hub, "Late", "u") == 0 && int_value_of(*g.hub, "Late", "u_writes") == 0,
                            "restart-unobserved @905ms: stale write must not mutate restarted Late");
                }

                // 1000ms: must return settled=false promptly.
                run_until_and_wait_paused(g.dctx.controls, 1000, "restart-unobserved: advance to 1000ms");
                wait_anchor_settled_at(*g.stub, 1000);
                {
                    const GetSnapshotReply rep =
                        call_get_snapshot_prompt(*g.stub, {"Late"}, settle_ms, 5s, "restart-unobserved @1000ms");
                    require(rep.consistent() && !rep.settled() && !find_pv(rep, "Late").settled(),
                            "restart-unobserved @1000ms: must return settled=false promptly");
                }

                // 1005ms gated: returns settled=false promptly while gated; after release, seq=3 settles.
                step_and_wait_paused(g.dctx.controls, 5, 1005, "restart-unobserved: step to 1005ms");
                eventually([&] { return file_exists(gate1005_in); }, "restart-unobserved @1005ms: Late entered gate1005");
                wait_anchor_settled_at(*g.stub, 1005);
                {
                    const GetSnapshotReply rep =
                        call_get_snapshot_prompt(*g.stub, {"Late"}, settle_ms, 5s, "restart-unobserved @1005ms gated");
                    require(rep.consistent() && !rep.settled() && !find_pv(rep, "Late").settled(),
                            "restart-unobserved @1005ms gated: must return settled=false promptly");
                }
                write_file_atomic(gate1005_go, "go\n");
                eventually(
                    [&] {
                        const auto snap = g.hub->latest("Late");
                        return snap && snap->time == SimTime{1005ms};
                    },
                    "restart-unobserved @1005ms: seq=3 arrives after release");
                {
                    const GetSnapshotReply rep =
                        call_get_snapshot_prompt(*g.stub, {"Late"}, settle_ms, 5s, "restart-unobserved @1005ms released");
                    const PeerValues& pv = find_pv(rep, "Late");
                    require(rep.consistent() && rep.settled() && pv.settled() &&
                                pv.snapshot().time_ns() == 1005'000'000,
                            "restart-unobserved @1005ms released: must settle at 1005ms");
                }
            });
    }

    // ------------------------------------------------------------------------
    // Restart-observed. Same-name restart observed control (905/1005ms grid wait + one-shot initial_inputs):
    //      StopPeer(old) -> StartPeer(Late, u=77) without drop-first-sample ->
    //      first_step == 805ms observed -> stale WriteBound & StopPeer rejected ->
    //      900/1000ms settle promptly -> 905ms settles on-grid ->
    //      1005ms gated blocks GetSnapshot until gate release, initial input applied once.
    // ------------------------------------------------------------------------
    {
        const TempDir sub_dir(dir, "grpc_restart_observed_control");
        const fs::path& sub = sub_dir.path;
        const fs::path gate1005_in = sub / "gate1005.in";
        const fs::path gate1005_go = sub / "gate1005.go";
        const fs::path u_marker = sub / "u_writes.txt";

        write_file_atomic(sub / "Anchor.behaviour", "step-ms 5\nstep-variables\n");
        write_file_atomic(sub / "Late.behaviour", "pid\nstep-ms 100\nsample-ms 100\nstep-variables\nrange-variables\n");
        write_sim_yaml(sub, ecu, {{"Anchor"}, {"Late"}}, {}, /*time_step_ms=*/5);

        const auto release_gate = [gate1005_go] { write_file_atomic(gate1005_go, "cleanup\n"); };
        run_grpc_scenario_at_805ms(sub, "restart-observed", release_gate, [&](GrpcRunContext& g) {
            const control::PeerInfo old_late = connected_peer_of(*g.hub, "Late");
            const long old_pid = read_pid_file(sub / "Late.pid");
            require(call_stop_peer(*g.stub, "Late", old_late.connection_id, old_late.incarnation).status.ok(),
                    "restart-observed: StopPeer(old Late) failed");
            eventually([&] { return !process_alive(old_pid); }, "restart-observed: OS reap of old Late");
            fs::remove(sub / "Late.pid", ec);

            write_file_atomic(sub / "Late.behaviour",
                              "pid\nstep-ms 100\nsample-ms 100\nstep-variables\nrange-variables\n"
                              "u-setter-marker " +
                                  process::shown_path(u_marker) + "\ngate-at-ms 1005 " +
                                  process::shown_path(gate1005_in) + " " + process::shown_path(gate1005_go) + "\n");

            const StartPeerCallResult restarted =
                call_start_peer(*g.stub, "Late", {control::Write{"u", std::int64_t{77}}});
            require(restarted.status.ok(), "restart-observed: StartPeer restart failed: " + restarted.status.error_message());
            eventually(
                [&] {
                    const auto info = find_peer_info(*g.hub, "Late");
                    return info && info->connected && info->first_step == std::optional<SimTime>(SimTime{805ms});
                },
                "restart-observed @805ms: observed first_step=805ms on restarted Late");
            require(int_value_of(*g.hub, "Late", "u") == 77 && int_value_of(*g.hub, "Late", "u_writes") == 1 &&
                        read_file_text(u_marker) == "1\n",
                    "restart-observed @805ms: initial input u=77 must apply once");

            // Stale WriteBound & StopPeer targeting old incarnation must be rejected without mutating u.
            {
                const WriteBoundCallResult stale_w =
                    call_write_bound_int(*g.stub, "Late", "u", 99, old_late.connection_id, old_late.incarnation);
                require(stale_w.status.ok() && stale_w.reply.has_operation() &&
                            stale_w.reply.operation().targets_size() == 1 &&
                            stale_w.reply.operation().targets(0).status() == TargetStatus::TARGET_STATUS_INVALID &&
                            stale_w.reply.operation().targets(0).applied_writes() == 0,
                        "restart-observed: stale WriteBound must reject with TARGET_STATUS_INVALID");
                const StopPeerCallResult stale_s =
                    call_stop_peer(*g.stub, "Late", old_late.connection_id, old_late.incarnation);
                require(stale_s.status.error_code() == grpc::StatusCode::FAILED_PRECONDITION &&
                            stale_s.reason == "connection-mismatch",
                        "restart-observed: stale StopPeer must reject with connection-mismatch");
            }

            run_until_and_wait_paused(g.dctx.controls, 900, "restart-observed: advance to 900ms");
            wait_anchor_settled_at(*g.stub, 900);
            {
                const GetSnapshotReply rep = call_get_snapshot_prompt(*g.stub, {"Late"}, settle_ms, 5s, "restart-observed @900ms");
                require(rep.consistent() && rep.settled() && find_pv(rep, "Late").snapshot().time_ns() == 805'000'000,
                        "restart-observed @900ms: off-grid must settle promptly");
            }

            // 905ms: on observed 805+100k grid -> GetSnapshot waits for seq=2 and settles at 905ms.
            step_and_wait_paused(g.dctx.controls, 5, 905, "restart-observed: step to 905ms");
            wait_anchor_settled_at(*g.stub, 905);
            {
                const GetSnapshotReply rep = call_get_snapshot_prompt(*g.stub, {"Late"}, settle_ms, 5s, "restart-observed @905ms");
                require(rep.consistent() && rep.settled() && find_pv(rep, "Late").snapshot().time_ns() == 905'000'000,
                        "restart-observed @905ms: on-grid must settle at 905ms");
                require(int_value_of(*g.hub, "Late", "u") == 77 && int_value_of(*g.hub, "Late", "u_writes") == 1 &&
                            read_file_text(u_marker) == "1\n",
                        "restart-observed @905ms: initial input u=77 must not be reapplied");
            }

            run_until_and_wait_paused(g.dctx.controls, 1000, "restart-observed: advance to 1000ms");
            wait_anchor_settled_at(*g.stub, 1000);
            {
                const GetSnapshotReply rep = call_get_snapshot_prompt(*g.stub, {"Late"}, settle_ms, 5s, "restart-observed @1000ms");
                require(rep.consistent() && rep.settled() && find_pv(rep, "Late").snapshot().time_ns() == 905'000'000,
                        "restart-observed @1000ms: off-grid must settle promptly");
            }

            // 1005ms gated wait.
            step_and_wait_paused(g.dctx.controls, 5, 1005, "restart-observed: step to 1005ms");
            eventually([&] { return file_exists(gate1005_in); }, "restart-observed @1005ms: Late entered gate1005");
            wait_anchor_settled_at(*g.stub, 1005);
            {
                const auto [short_st, short_rep] = call_get_snapshot_status(*g.stub, {"Late"}, 150, 15s);
                require(short_st.error_code() == grpc::StatusCode::DEADLINE_EXCEEDED,
                        "restart-observed @1005ms: observed restarted Late must block GetSnapshot while gated");
                RpcTask waiter("restart_observed_1005", {"Late"}, *g.stub, settle_ms, release_gate);
                const auto [probe_st, probe_rep] = call_get_snapshot_status(*g.stub, {"Late"}, 0, 15s);
                require(probe_st.ok() && !probe_rep.settled() && !waiter.done.load(std::memory_order_acquire),
                        "restart-observed @1005ms: waiter must block until gate1005 release");
                write_file_atomic(gate1005_go, "go\n");
                require(waiter.future.wait_for(scaled_timeout(10s)) == std::future_status::ready,
                        "restart-observed @1005ms: waiter did not unblock after gate1005 release");
                const GetSnapshotReply rep = waiter.future.get();
                waiter.join();
                require(rep.consistent() && rep.settled() && find_pv(rep, "Late").snapshot().time_ns() == 1005'000'000,
                        "restart-observed @1005ms: must settle at 1005ms after gate1005 release");
                require(int_value_of(*g.hub, "Late", "u") == 77 && int_value_of(*g.hub, "Late", "u_writes") == 1 &&
                            read_file_text(u_marker) == "1\n",
                        "restart-observed @1005ms: initial input u=77 must not be reapplied");
            }
        });
    }

    // ------------------------------------------------------------------------
    // Initial-add. Initial individual A via run_initial_individual_peer(A) + --control ->
    //     0 probes / 0 spawns of standby B -> real gRPC StartPeer("B", u=55) ->
    //     A continues (steps + independent CAN) -> B one-shot initial input ->
    //     GetSnapshot (A=0-origin, B=unobserved non-zero origin -> observed wait) ->
    //     StopPeer(B) & same-name restart B.
    // ------------------------------------------------------------------------
    {
        const TempDir sub_dir(dir, "grpc_initial_individual_a_add_b");
        const fs::path& sub = sub_dir.path;
        InvocationTracker tracker(sub / "invocations");
        tracker.enable_in(sub);

        const fs::path b_mark805 = sub / "b_mark805.txt";
        const fs::path b_m2 = sub / "b_u2.txt";
        const fs::path b_g1050_in = sub / "b_g1050.in";
        const fs::path b_g1050_go = sub / "b_g1050.go";

        write_file_atomic(sub / "A.behaviour",
                          "pid\nstep-ms 5\nsample-ms 5\ntalk CAN0\nhear-count CAN0\nstep-variables\nrange-variables\n");
        write_file_atomic(sub / "B.behaviour",
                          "pid\nstep-ms 100\nsample-ms 100\ntalk CAN0\nhear-count CAN0\nstep-variables\nrange-variables\n"
                          "drop-first-sample\nmark-at-ms 805 " +
                              process::shown_path(b_mark805) + "\n");
        write_sim_yaml(sub, ecu, {{"A"}, {"B"}}, {"CAN0"}, /*time_step_ms=*/5);

        launch::detail::IndividualStartRequest init_req;
        init_req.current_manager_id = "mgr-1";
        init_req.expected_manager_id = "mgr-1";
        init_req.vehicle_config_path = process::shown_path(sub / "sim.yaml");
        init_req.registered_name = "A";
        init_req.describe_timeout = scaled_timeout(15s);

        launch::RunRequest run_req;
        run_req.intent.start_paused = true;
        run_req.host.log_dir = sub / "logs";
        run_req.host.control.emplace().listen = "127.0.0.1:0";

        ControlAddrLatch addr_latch;
        const auto release_b_gate = [b_g1050_go] { write_file_atomic(b_g1050_go, "cleanup\n"); };
        const auto init_res = run_with_driver(
            /*start_paused=*/true, /*control_server=*/true,
            [&](runner::RunObservers& obs, launch::RunLent& lent) {
                return launch::detail::run_initial_individual_peer(init_req, run_req, obs, lent);
            },
            [&](DriverContext& dctx) {
                const std::shared_ptr<control::Hub> h = dctx.hub_latch.wait();
                auto channel = grpc::CreateChannel(addr_latch.wait(), grpc::InsecureChannelCredentials());
                auto stub = ControlService::NewStub(channel);

                require(has_feature(call_ping(*stub), "peer-control-v1"),
                        "initial-add: initial individual run control server must advertise peer-control-v1");
                require(dctx.controls.time().wait_paused(scaled_timeout(30s)) == std::optional<SimTime>(SimTime{}),
                        "initial-add: initial hold at t=0");
                require(tracker.count("B", "describe") == 0 && tracker.count("B", "spawn") == 0,
                        "initial-add: standby B must have 0 probes and 0 spawns during initial A startup");
                {
                    const ListPeersReply lp = call_list_peers(*stub);
                    const auto a_lp = find_peer_in_list(lp, "A");
                    require(a_lp && a_lp->connected() && !find_peer_in_list(lp, "B").has_value(),
                            "initial-add: ListPeers must contain only A before adding B");
                }

                run_until_and_wait_paused(dctx.controls, 800, "initial-add: advance A to 800ms");
                step_and_wait_paused(dctx.controls, 5, 805, "initial-add: step A to 805ms");
                {
                    const GetSnapshotReply rep = call_get_snapshot_prompt(*stub, {"A"}, settle_ms, 5s, "initial-add A@805ms");
                    require(rep.consistent() && rep.settled() && find_pv(rep, "A").snapshot().time_ns() == 805'000'000,
                            "initial-add: A (0-origin) must settle at 805ms");
                }
                const control::PeerInfo a_init = connected_peer_of(*h, "A");
                const long a_pid = read_pid_file(sub / "A.pid");
                const std::int64_t a_steps_0 = int_value_of(*h, "A", "step_count");
                require(a_init.first_step == std::optional<SimTime>(SimTime{}), "initial-add: A must have 0-origin first_step");

                // Add fixed_config-defined B via real gRPC StartPeer (drop-first-sample unobserved path).
                const StartPeerCallResult add_b = call_start_peer(*stub, "B");
                require(add_b.status.ok(), "initial-add: StartPeer(B) failed: " + add_b.status.error_message());
                const std::uint64_t b_conn1 = add_b.reply.connection_id();
                const std::string b_inc1 = add_b.reply.incarnation();
                require(b_conn1 != 0 && !b_inc1.empty(), "initial-add: invalid StartPeer(B) reply");
                require(tracker.count("B", "spawn") == 1, "initial-add: B must be spawned once");
                const long b_pid1 = read_pid_file(sub / "B.pid");
                require(process_alive(b_pid1), "initial-add: B PID must be alive");

                eventually([&] { return file_exists(b_mark805); }, "initial-add @805ms: B executed dropped seq=1");
                {
                    const GetSnapshotReply rep =
                        call_get_snapshot_prompt(*stub, {"A", "B"}, settle_ms, 5s, "initial-add {A,B}@805ms");
                    require(rep.consistent() && !rep.settled(), "initial-add @805ms: overall settled must be false");
                    require(find_pv(rep, "A").settled() && !find_pv(rep, "B").settled(),
                            "initial-add @805ms: A (0-origin) settled=true, B (unobserved non-zero origin) settled=false");
                }

                // 900ms: A settles at 900ms; B (unobserved) returns settled=false promptly.
                run_until_and_wait_paused(dctx.controls, 900, "initial-add: advance to 900ms");
                {
                    const GetSnapshotReply rep_a = call_get_snapshot_prompt(*stub, {"A"}, settle_ms, 5s, "initial-add A@900ms");
                    require(rep_a.consistent() && rep_a.settled() &&
                                find_pv(rep_a, "A").snapshot().time_ns() == 900'000'000,
                            "initial-add @900ms: A must settle at 900ms");
                    const GetSnapshotReply rep_b = call_get_snapshot_prompt(*stub, {"B"}, settle_ms, 5s, "initial-add B@900ms");
                    require(rep_b.consistent() && !rep_b.settled() && !find_pv(rep_b, "B").settled(),
                            "initial-add @900ms: B must return settled=false promptly");
                }

                // 905ms: B seq=2 arrives -> settled=true, initial input applied once, A & B exchange CAN.
                step_and_wait_paused(dctx.controls, 5, 905, "initial-add: step to 905ms");
                eventually(
                    [&] {
                        const auto snap = h->latest("B");
                        return snap && snap->time == SimTime{905ms};
                    },
                    "initial-add @905ms: B seq=2 arrives");
                {
                    const GetSnapshotReply rep =
                        call_get_snapshot_prompt(*stub, {"A", "B"}, settle_ms, 5s, "initial-add {A,B}@905ms");
                    require(rep.consistent() && rep.settled() && find_pv(rep, "A").settled() &&
                                find_pv(rep, "B").settled() &&
                                find_pv(rep, "B").snapshot().time_ns() == 905'000'000,
                            "initial-add @905ms: both A and B must settle at 905ms");
                    const control::PeerInfo a_now = connected_peer_of(*h, "A");
                    require(a_now.connection_id == a_init.connection_id && a_now.incarnation == a_init.incarnation &&
                                process_alive(a_pid) && int_value_of(*h, "A", "step_count") > a_steps_0,
                            "initial-add: A must continue uninterrupted after adding B");
                    require(int_value_of(*h, "A", "heard_frames") > 0 && int_value_of(*h, "B", "heard_frames") > 0,
                            "initial-add: independent CAN communication between A and B must be active");
                }

                // Stop B via real gRPC StopPeer; verify A continues uninterrupted (steps + CAN TX).
                const std::int64_t a_steps_before_stop = int_value_of(*h, "A", "step_count");
                const std::int64_t a_heard_before_stop = int_value_of(*h, "A", "heard_frames");
                {
                    const StopPeerCallResult stop_b = call_stop_peer(*stub, "B", b_conn1, b_inc1);
                    require(stop_b.status.ok() && !stop_b.reply.forced(),
                            "initial-add: StopPeer(B) failed: " + stop_b.status.error_message());
                    eventually([&] { return !process_alive(b_pid1); }, "initial-add: OS reap of B1");
                    fs::remove(sub / "B.pid", ec);
                }

                run_until_and_wait_paused(dctx.controls, 950, "initial-add: advance A alone to 950ms");
                {
                    const GetSnapshotReply rep_a = call_get_snapshot_prompt(*stub, {"A"}, settle_ms, 5s, "initial-add A@950ms");
                    require(rep_a.consistent() && rep_a.settled() &&
                                find_pv(rep_a, "A").snapshot().time_ns() == 950'000'000,
                            "initial-add @950ms: A must continue stepping after StopPeer(B)");
                    const control::PeerInfo a_now = connected_peer_of(*h, "A");
                    require(a_now.connection_id == a_init.connection_id && a_now.incarnation == a_init.incarnation &&
                                process_alive(a_pid) && int_value_of(*h, "A", "step_count") > a_steps_before_stop &&
                                try_bool_value(*h, "A", "ecu.bus.CAN0.tx") == std::optional<bool>(true),
                            "initial-add @950ms: A must remain intact and keep CAN TX active while B is stopped");
                }

                // Same-name restart B at 950ms WITHOUT drop-first-sample, WITH gate at 1050ms -> observed grid wait.
                write_file_atomic(
                    sub / "B.behaviour",
                    "pid\nstep-ms 100\nsample-ms 100\ntalk CAN0\nhear-count CAN0\nstep-variables\nrange-variables\n"
                    "u-setter-marker " +
                        process::shown_path(b_m2) + "\ngate-at-ms 1050 " + process::shown_path(b_g1050_in) + " " +
                        process::shown_path(b_g1050_go) + "\n");
                const StartPeerCallResult restart_b =
                    call_start_peer(*stub, "B", {control::Write{"u", std::int64_t{88}}});
                require(restart_b.status.ok(), "initial-add: restart StartPeer(B) failed: " + restart_b.status.error_message());
                const std::uint64_t b_conn2 = restart_b.reply.connection_id();
                const std::string b_inc2 = restart_b.reply.incarnation();
                const long b_pid2 = read_pid_file(sub / "B.pid");
                require(b_conn2 > b_conn1 && b_inc2 != b_inc1 && b_pid2 != b_pid1,
                        "initial-add: restarted B must have new connection_id, incarnation, and PID");

                eventually(
                    [&] {
                        const auto info = find_peer_info(*h, "B");
                        return info && info->connected && info->first_step == std::optional<SimTime>(SimTime{950ms});
                    },
                    "initial-add @950ms: restarted B observed first_step=950ms");
                require(int_value_of(*h, "B", "u") == 88 && int_value_of(*h, "B", "u_writes") == 1 &&
                            read_file_text(b_m2) == "1\n",
                        "initial-add @950ms: restarted B initial input u=88 must apply once");

                // 1000ms: off-grid for B (950 + 100k) -> settles promptly with 950ms snapshot.
                run_until_and_wait_paused(dctx.controls, 1000, "initial-add: advance to 1000ms");
                {
                    const GetSnapshotReply rep =
                        call_get_snapshot_prompt(*stub, {"A", "B"}, settle_ms, 5s, "initial-add {A,B}@1000ms");
                    require(rep.consistent() && rep.settled() &&
                                find_pv(rep, "A").snapshot().time_ns() == 1000'000'000 &&
                                find_pv(rep, "B").snapshot().time_ns() == 950'000'000,
                            "initial-add @1000ms: off-grid observed B must settle promptly with 950ms snapshot");
                }

                // 1050ms: on-grid for B (950 + 100) and gated -> GetSnapshot waits until gate release.
                run_until_and_wait_paused(dctx.controls, 1050, "initial-add: advance to 1050ms");
                eventually([&] { return file_exists(b_g1050_in); }, "initial-add @1050ms: B entered gate1050");
                {
                    const auto [short_st, short_rep] = call_get_snapshot_status(*stub, {"B"}, 150, 15s);
                    require(short_st.error_code() == grpc::StatusCode::DEADLINE_EXCEEDED,
                            "initial-add @1050ms: observed B must block GetSnapshot while gated");
                    RpcTask waiter("initial_add_1050", {"B"}, *stub, settle_ms, release_b_gate);
                    const auto [probe_st, probe_rep] = call_get_snapshot_status(*stub, {"B"}, 0, 15s);
                    require(probe_st.ok() && !probe_rep.settled() && !waiter.done.load(std::memory_order_acquire),
                            "initial-add @1050ms: waiter must block until gate1050 release");
                    write_file_atomic(b_g1050_go, "go\n");
                    require(waiter.future.wait_for(scaled_timeout(10s)) == std::future_status::ready,
                            "initial-add @1050ms: waiter did not unblock after gate1050 release");
                    const GetSnapshotReply rep = waiter.future.get();
                    waiter.join();
                    require(rep.consistent() && rep.settled() &&
                                find_pv(rep, "B").snapshot().time_ns() == 1050'000'000,
                            "initial-add @1050ms: B must settle at 1050ms after gate release");
                    require(int_value_of(*h, "B", "u_writes") == 1 && read_file_text(b_m2) == "1\n",
                            "initial-add @1050ms: restarted B initial input must not be reapplied");
                    require(int_value_of(*h, "A", "heard_frames") > a_heard_before_stop &&
                                int_value_of(*h, "B", "heard_frames") > 0,
                            "initial-add @1050ms: CAN traffic between A and restarted B must continue");
                }

                dctx.stop();
            },
            [&](std::string_view line) { addr_latch.on_line(line); }, release_b_gate);
        require(init_res.report.ok(), "initial-add initial individual run failed: " + init_res.report.message());
    }
}

void real_grpc_peer_control_rejections_timeout_and_scenario_exclusion(const fs::path& ecu, const fs::path&,
                                                                      const fs::path& dir)
{
    // ------------------------------------------------------------------------
    // Rejections-timeout. Rejections (unknown-participant, already-active, connection-mismatch)
    //     + fault-scoped StartPeer timeout_ms -> DEADLINE_EXCEEDED -> immediate
    //     re-operation rejected with peer-op-busy -> delayed completion -> next
    //     legitimate StopPeer succeeds and reaps PID.
    // ------------------------------------------------------------------------
    {
        const TempDir sub_dir(dir, "grpc_rejections_and_timeout");
        const fs::path& sub = sub_dir.path;
        InvocationTracker tracker(sub / "invocations");
        tracker.enable_in(sub);
        const fs::path connect_go = sub / "b_connect.go";

        write_file_atomic(sub / "A.behaviour", "pid\ntalk CAN0\nhear-count CAN0\nstep-variables\nrange-variables\n");
        write_file_atomic(sub / "B.behaviour",
                          "pid\ntalk CAN0\nhear-count CAN0\nstep-variables\nwait-file-before-connect " +
                              process::shown_path(connect_go) + "\n");
        write_file_atomic(sub / "C.behaviour", "pid\nstep-variables\n");
        write_sim_yaml(sub, ecu, {{"A"}, {"B", /*enabled=*/false}, {"C", /*enabled=*/false}}, {"CAN0"});

        launch::RunRequest asked = sim_of(sub, /*start_paused=*/false);
        asked.host.start_timeout_ms = scaled_timeout(30s).count();
        asked.host.control.emplace().listen = "127.0.0.1:0";

        ControlAddrLatch addr_latch;
        const auto release_connect = [connect_go] { write_file_atomic(connect_go, "cleanup\n"); };
        run_file_with_driver(
            asked, "rejections-timeout",
            [&](DriverContext& dctx) {
                const std::shared_ptr<control::Hub> h = dctx.hub_latch.wait();
                auto channel = grpc::CreateChannel(addr_latch.wait(), grpc::InsecureChannelCredentials());
                auto stub = ControlService::NewStub(channel);

                eventually([&] { return try_int_value(*h, "A", "step_count").value_or(0) >= 3; }, "rejections-timeout: A stepping");
                const control::PeerInfo a_info = connected_peer_of(*h, "A");
                const long a_pid = read_pid_file(sub / "A.pid");
                const std::int64_t a_steps_0 = int_value_of(*h, "A", "step_count");
                require(tracker.count("A", "spawn") == 1 && tracker.count("B", "spawn") == 0 &&
                            tracker.count("C", "spawn") == 0,
                        "rejections-timeout: initial spawn counts mismatch");

                // 1a. Undefined alias StartPeer("NoSuchEcu") -> unknown-participant, 0 spawns, A unaffected.
                {
                    const StartPeerCallResult r = call_start_peer(*stub, "NoSuchEcu");
                    require(r.status.error_code() == grpc::StatusCode::FAILED_PRECONDITION &&
                                r.reason == "unknown-participant",
                            "rejections-timeout: unknown alias expected FAILED_PRECONDITION/unknown-participant, got code=" +
                                std::to_string(static_cast<int>(r.status.error_code())) + " reason=" + r.reason);
                    require(tracker.count("NoSuchEcu", "spawn") == 0, "rejections-timeout: unknown alias must spawn 0 processes");
                }

                // 1b. Duplicate start StartPeer("A") -> already-active, 0 extra spawns.
                {
                    const StartPeerCallResult r = call_start_peer(*stub, "A");
                    require(r.status.error_code() == grpc::StatusCode::FAILED_PRECONDITION &&
                                r.reason == "already-active",
                            "rejections-timeout: duplicate A expected FAILED_PRECONDITION/already-active, got code=" +
                                std::to_string(static_cast<int>(r.status.error_code())) + " reason=" + r.reason);
                    require(tracker.count("A", "spawn") == 1, "rejections-timeout: duplicate start must not spawn A again");
                }

                // 1c. Stale/mismatched StopPeer targeting wrong connection_id -> connection-mismatch.
                {
                    const StopPeerCallResult r =
                        call_stop_peer(*stub, "A", a_info.connection_id + 999, a_info.incarnation);
                    require(r.status.error_code() == grpc::StatusCode::FAILED_PRECONDITION &&
                                r.reason == "connection-mismatch",
                            "rejections-timeout: mismatched StopPeer expected FAILED_PRECONDITION/connection-mismatch, got code=" +
                                std::to_string(static_cast<int>(r.status.error_code())) + " reason=" + r.reason);
                }

                // Confirm A was completely unaffected by all rejections.
                eventually([&] { return try_int_value(*h, "A", "step_count").value_or(0) >= a_steps_0 + 2; },
                           "rejections-timeout: A continues stepping after rejections");
                {
                    const control::PeerInfo a_now = connected_peer_of(*h, "A");
                    require(a_now.connection_id == a_info.connection_id && a_now.incarnation == a_info.incarnation &&
                                process_alive(a_pid),
                            "rejections-timeout: A identity/PID must remain intact after rejections");
                }

                // 2. Fault-scoped short timeout_ms on StartPeer("B") while B waits on connect_go:
                //    returns DEADLINE_EXCEEDED -> immediate re-ops fail with peer-op-busy ->
                //    release connect_go -> B finishes starting -> next StopPeer("B") succeeds.
                {
                    const auto short_timeout_ms =
                        static_cast<std::uint32_t>(scaled_timeout(1500ms).count());
                    const StartPeerCallResult timed_out = call_start_peer(*stub, "B", {}, short_timeout_ms);
                    require(timed_out.status.error_code() == grpc::StatusCode::DEADLINE_EXCEEDED,
                            "rejections-timeout: gated StartPeer(B) expected DEADLINE_EXCEEDED, got code=" +
                                std::to_string(static_cast<int>(timed_out.status.error_code())) + " msg=" +
                                timed_out.status.error_message());
                    require(dctx.controls.peer_op_busy(),
                            "rejections-timeout: B must be in-flight (peer_op_busy) after DEADLINE_EXCEEDED");
                    eventually([&] { return tracker.count("B", "spawn") == 1; },
                               "rejections-timeout: B must be spawned after DEADLINE_EXCEEDED");

                    // Immediate re-operations while delayed B start is still in flight must fail with peer-op-busy.
                    const StartPeerCallResult busy_start = call_start_peer(*stub, "C");
                    require(busy_start.status.error_code() == grpc::StatusCode::FAILED_PRECONDITION &&
                                busy_start.reason == "peer-op-busy",
                            "rejections-timeout: StartPeer(C) during busy op expected peer-op-busy, got reason=" + busy_start.reason);
                    require(tracker.count("C", "spawn") == 0, "rejections-timeout: busy-rejected StartPeer(C) must spawn 0 processes");

                    const StopPeerCallResult busy_stop =
                        call_stop_peer(*stub, "A", a_info.connection_id, a_info.incarnation);
                    require(busy_stop.status.error_code() == grpc::StatusCode::FAILED_PRECONDITION &&
                                busy_stop.reason == "peer-op-busy",
                            "rejections-timeout: StopPeer(A) during busy op expected peer-op-busy, got reason=" + busy_stop.reason);
                    require(process_alive(a_pid), "rejections-timeout: busy-rejected StopPeer(A) must leave A alive");

                    // Allow delayed B start to finish cleanly.
                    write_file_atomic(connect_go, "go\n");
                    eventually([&] { return !dctx.controls.peer_op_busy(); }, "rejections-timeout: delayed StartPeer(B) completes");
                    eventually(
                        [&] {
                            const auto b_lp = find_peer_in_list(call_list_peers(*stub), "B");
                            return b_lp.has_value() && b_lp->connected() && b_lp->connection_id() != 0 &&
                                   !b_lp->incarnation().empty();
                        },
                        "rejections-timeout: B visible as connected in ListPeers after delayed completion");

                    const auto b_lp = find_peer_in_list(call_list_peers(*stub), "B");
                    require(b_lp.has_value(), "rejections-timeout: B missing from ListPeers");
                    const long b_pid = read_pid_file(sub / "B.pid");
                    require(process_alive(b_pid), "rejections-timeout: delayed-started B PID must be alive");

                    // Next legitimate operation (StopPeer on B) must now succeed and reap B.
                    const StopPeerCallResult stop_b =
                        call_stop_peer(*stub, "B", b_lp->connection_id(), b_lp->incarnation());
                    require(stop_b.status.ok() && !stop_b.reply.forced() &&
                                stop_b.reply.connection_id() == b_lp->connection_id(),
                            "rejections-timeout: post-completion StopPeer(B) failed: " + stop_b.status.error_message());
                    eventually([&] { return !process_alive(b_pid); }, "rejections-timeout: OS reap of B after StopPeer");

                    // Stopping already-stopped B with its old target must be rejected.
                    const StopPeerCallResult stale_b =
                        call_stop_peer(*stub, "B", b_lp->connection_id(), b_lp->incarnation());
                    require(stale_b.status.error_code() == grpc::StatusCode::FAILED_PRECONDITION &&
                                (stale_b.reason == "unknown-participant" || stale_b.reason == "target-not-running" ||
                                 stale_b.reason == "connection-mismatch"),
                            "rejections-timeout: StopPeer on already-stopped B expected unknown-participant/target-not-running/"
                            "connection-mismatch, got " +
                                stale_b.reason);
                }

                dctx.stop();
            },
            /*expect_ok=*/true, [&](std::string_view line) { addr_latch.on_line(line); }, release_connect);
    }

    // ------------------------------------------------------------------------
    // Scenario-exclusion. Dynamic scenario exclusion (allow_scenarios = true) + global Stop
    //     (Admin) during active scenario + clean detach/shutdown without hang:
    //     WriteBound / ForgetPeer / StartPeer / StopPeer all fail with
    //     FAILED_PRECONDITION + scenario-running while scenario runs; recover
    //     after scenario completes; global Stop (Admin) succeeds during active
    //     scenario #2 and exits cleanly.
    // ------------------------------------------------------------------------
    {
        const TempDir sub_dir(dir, "grpc_dynamic_scenario_exclusion");
        const fs::path& sub = sub_dir.path;
        InvocationTracker tracker(sub / "invocations");
        tracker.enable_in(sub);
        const fs::path creds = write_credentials_file(sub);

        write_file_atomic(sub / "A.behaviour", "pid\nstep-variables\nrange-variables\n");
        write_file_atomic(sub / "B.behaviour", "pid\nstep-variables\n");
        write_sim_yaml(sub, ecu, {{"A"}, {"B", /*enabled=*/false}});

        launch::RunRequest asked = sim_of(sub, /*start_paused=*/false);
        asked.intent.allow_scenarios = true;
        asked.host.control.emplace().listen = "127.0.0.1:0";
        asked.host.control->credentials = process::shown_path(creds);

        ControlAddrLatch addr_latch;
        const launch::RunReport report = run_file_with_driver(
            asked, "scenario-exclusion",
            [&](DriverContext& dctx) {
                const std::shared_ptr<control::Hub> h = dctx.hub_latch.wait();
                auto channel = grpc::CreateChannel(addr_latch.wait(), grpc::InsecureChannelCredentials());
                auto stub = ControlService::NewStub(channel);

                eventually([&] { return try_int_value(*h, "A", "step_count").value_or(0) >= 2; }, "scenario-exclusion: A stepping");
                const control::PeerInfo a_info = connected_peer_of(*h, "A");
                const long a_pid = read_pid_file(sub / "A.pid");

                apply_time_cmd(dctx.controls, runner::Command::make("pause"), "scenario-exclusion: pause before scenario #1");
                eventually([&] { return dctx.controls.time().wait_paused(200ms).has_value(); }, "scenario-exclusion: wait paused #1");

                runner::DynamicScenarioRequest dyn;
                dyn.command_id = 1;
                dyn.yaml = "vehicle_sil_scenario: 2\n"
                           "steps:\n"
                           "  - set: { A.u: 9 }\n"
                           "  - at_ms: 20\n"
                           "    expect: { A.u: 9 }\n";
                const runner::Command dyn1 = dctx.controls.submit_dynamic_scenario(dyn, "api");
                require(dyn1.accepted && dctx.controls.state().scenario, "scenario-exclusion: dynamic scenario #1 must be running");

                // All 4 write/peer-control RPCs must fail with FAILED_PRECONDITION + scenario-running.
                {
                    const WriteBoundCallResult wb = call_write_bound_int(
                        *stub, "A", "u", 11, a_info.connection_id, a_info.incarnation, kOperatorToken);
                    require(wb.status.error_code() == grpc::StatusCode::FAILED_PRECONDITION &&
                                wb.reason == "scenario-running",
                            "scenario-exclusion: WriteBound during scenario expected scenario-running, got reason=" + wb.reason);

                    const GrpcCallStatus fp = call_forget_peer(*stub, "A", kOperatorToken);
                    require(fp.status.error_code() == grpc::StatusCode::FAILED_PRECONDITION &&
                                fp.reason == "scenario-running",
                            "scenario-exclusion: ForgetPeer during scenario expected scenario-running, got reason=" + fp.reason);

                    const StartPeerCallResult sp = call_start_peer(*stub, "B", {}, 0, kOperatorToken);
                    require(sp.status.error_code() == grpc::StatusCode::FAILED_PRECONDITION &&
                                sp.reason == "scenario-running",
                            "scenario-exclusion: StartPeer during scenario expected scenario-running, got reason=" + sp.reason);
                    require(tracker.count("B", "spawn") == 0,
                            "scenario-exclusion: StartPeer rejected during scenario must spawn 0 processes");

                    const StopPeerCallResult stp =
                        call_stop_peer(*stub, "A", a_info.connection_id, a_info.incarnation, 0, kOperatorToken);
                    require(stp.status.error_code() == grpc::StatusCode::FAILED_PRECONDITION &&
                                stp.reason == "scenario-running",
                            "scenario-exclusion: StopPeer during scenario expected scenario-running, got reason=" + stp.reason);
                    require(process_alive(a_pid), "scenario-exclusion: rejected StopPeer during scenario must leave A alive");
                }

                // Resume so scenario #1 finishes, then verify StartPeer & StopPeer recover.
                apply_time_cmd(dctx.controls, runner::Command::make("resume"), "scenario-exclusion: resume scenario #1");
                eventually([&] { return !dctx.controls.state().scenario; }, "scenario-exclusion: scenario #1 finishes");
                {
                    const StartPeerCallResult sp = call_start_peer(*stub, "B", {}, 0, kOperatorToken);
                    require(sp.status.ok() && sp.reply.connection_id() != 0,
                            "scenario-exclusion: StartPeer(B) must recover after scenario ends: " + sp.status.error_message());
                    const long b_pid = read_pid_file(sub / "B.pid");
                    require(process_alive(b_pid), "scenario-exclusion: started B PID must be alive");

                    const StopPeerCallResult stp = call_stop_peer(
                        *stub, "B", sp.reply.connection_id(), sp.reply.incarnation(), 0, kOperatorToken);
                    require(stp.status.ok() && !stp.reply.forced(),
                            "scenario-exclusion: StopPeer(B) must recover after scenario ends: " + stp.status.error_message());
                    eventually([&] { return !process_alive(b_pid); }, "scenario-exclusion: OS reap of B after recovery StopPeer");
                }

                // Start scenario #2 and issue global Stop (Admin) while scenario #2 is active.
                apply_time_cmd(dctx.controls, runner::Command::make("pause"), "scenario-exclusion: pause before scenario #2");
                eventually([&] { return dctx.controls.time().wait_paused(200ms).has_value(); }, "scenario-exclusion: wait paused #2");
                dyn.command_id = 2;
                const runner::Command dyn2 = dctx.controls.submit_dynamic_scenario(dyn, "api");
                require(dyn2.accepted && dctx.controls.state().scenario, "scenario-exclusion: dynamic scenario #2 must be running");

                require(call_global_stop(*stub, "op denied", kOperatorToken).status.error_code() ==
                            grpc::StatusCode::PERMISSION_DENIED,
                        "scenario-exclusion: Operator must not be allowed to call global Stop");
                require(call_global_stop(*stub, "admin stop during scenario", kAdminToken).status.ok(),
                        "scenario-exclusion: Admin global Stop during dynamic scenario must succeed");
            },
            /*expect_ok=*/false, [&](std::string_view line) { addr_latch.on_line(line); });
        require(report.result() == launch::RunResult::Incomplete,
                "scenario-exclusion: Admin global Stop during dynamic scenario must end cleanly as Incomplete, got: " +
                    report.message());
        require(report.run && report.run->scenario.dynamic_results.size() == 2 &&
                    report.run->scenario.dynamic_results[0].result.status == scenario::ScenarioStatus::Passed &&
                    report.run->scenario.dynamic_results[1].result.status == scenario::ScenarioStatus::Incomplete,
                "scenario-exclusion: expected one result each for the completed and interrupted scenarios");
    }

    // ------------------------------------------------------------------------
    // Stop-in-flight. Global Stop (Admin) during an in-flight individual StartPeer +
    //     detach() -> ControlServer::shutdown() exits without hanging.
    // ------------------------------------------------------------------------
    {
        const TempDir sub_dir(dir, "grpc_global_stop_during_start_peer");
        const fs::path& sub = sub_dir.path;
        InvocationTracker tracker(sub / "invocations");
        tracker.enable_in(sub);
        const fs::path creds = write_credentials_file(sub);
        const fs::path connect_go = sub / "b_connect.go";

        write_file_atomic(sub / "A.behaviour", "pid\nstep-variables\n");
        write_file_atomic(sub / "B.behaviour",
                          "pid\nstep-variables\nwait-file-before-connect " + process::shown_path(connect_go) + "\n");
        write_sim_yaml(sub, ecu, {{"A"}, {"B", /*enabled=*/false}});

        launch::RunRequest asked = sim_of(sub, /*start_paused=*/false);
        asked.host.start_timeout_ms = scaled_timeout(30s).count();
        asked.host.control.emplace().listen = "127.0.0.1:0";
        asked.host.control->credentials = process::shown_path(creds);

        ControlAddrLatch addr_latch;
        const auto release_connect = [connect_go] { write_file_atomic(connect_go, "cleanup\n"); };
        const launch::RunReport report = run_file_with_driver(
            asked, "stop-in-flight",
            [&](DriverContext& dctx) {
                const std::shared_ptr<control::Hub> h = dctx.hub_latch.wait();
                auto channel = grpc::CreateChannel(addr_latch.wait(), grpc::InsecureChannelCredentials());
                auto stub = ControlService::NewStub(channel);

                eventually([&] { return try_int_value(*h, "A", "step_count").value_or(0) >= 2; }, "stop-in-flight: A stepping");

                // StartPeer(B) blocks in Runner waiting on connect_go; do NOT release connect_go before Stop.
                AsyncStartPeerTask in_flight(*stub, "B", /*timeout_ms=*/0, kOperatorToken, release_connect);
                eventually([&] { return tracker.count("B", "spawn") == 1 && dctx.controls.peer_op_busy(); },
                           "stop-in-flight: in-flight StartPeer(B) spawned and active");

                const GrpcCallStatus st = call_global_stop(*stub, "admin stop during peer start", kAdminToken);
                require(st.status.ok(), "stop-in-flight: Admin global Stop during in-flight StartPeer must succeed");

                require(in_flight.future.wait_for(scaled_timeout(20s)) == std::future_status::ready,
                        "stop-in-flight: in-flight StartPeer hung after global Stop / detach");
                const StartPeerCallResult sp_res = in_flight.future.get();
                in_flight.join();
                require(!sp_res.status.ok() &&
                            (sp_res.status.error_code() == grpc::StatusCode::FAILED_PRECONDITION ||
                             sp_res.status.error_code() == grpc::StatusCode::CANCELLED),
                        "stop-in-flight: interrupted StartPeer expected FAILED_PRECONDITION or CANCELLED, got code=" +
                            std::to_string(static_cast<int>(sp_res.status.error_code())) + " reason=" + sp_res.reason);
            },
            /*expect_ok=*/true, [&](std::string_view line) { addr_latch.on_line(line); }, release_connect);
        require(report.ok(), "stop-in-flight: run_file must exit cleanly without hang after global Stop: " + report.message());
    }

    // ------------------------------------------------------------------------
    // Auth-roles. Real gRPC authentication role boundaries (Viewer / Operator / Admin):
    //     - Unauthenticated -> UNAUTHENTICATED
    //     - Viewer -> StartPeer / StopPeer / Stop = PERMISSION_DENIED (0 probes/spawns)
    //     - Operator -> StartPeer & StopPeer allowed; global Stop = PERMISSION_DENIED
    //     - Admin -> global Stop allowed
    // ------------------------------------------------------------------------
    {
        const TempDir sub_dir(dir, "grpc_auth_roles");
        const fs::path& sub = sub_dir.path;
        InvocationTracker tracker(sub / "invocations");
        tracker.enable_in(sub);
        const fs::path creds = write_credentials_file(sub);

        write_file_atomic(sub / "A.behaviour", "pid\nstep-variables\n");
        write_file_atomic(sub / "B.behaviour", "pid\nstep-variables\n");
        write_sim_yaml(sub, ecu, {{"A"}, {"B", /*enabled=*/false}});

        launch::RunRequest asked = sim_of(sub, /*start_paused=*/false);
        asked.host.control.emplace().listen = "127.0.0.1:0";
        asked.host.control->credentials = process::shown_path(creds);

        ControlAddrLatch addr_latch;
        const launch::RunReport report = run_file_with_driver(
            asked, "auth-roles",
            [&](DriverContext& dctx) {
                const std::shared_ptr<control::Hub> h = dctx.hub_latch.wait();
                auto channel = grpc::CreateChannel(addr_latch.wait(), grpc::InsecureChannelCredentials());
                auto stub = ControlService::NewStub(channel);

                eventually([&] { return try_int_value(*h, "A", "step_count").value_or(0) >= 2; }, "auth-roles: A stepping");
                const control::PeerInfo a_info = connected_peer_of(*h, "A");
                const long a_pid = read_pid_file(sub / "A.pid");

                // Unauthenticated callers must fail with UNAUTHENTICATED.
                require(call_start_peer(*stub, "B").status.error_code() == grpc::StatusCode::UNAUTHENTICATED,
                        "auth-roles: unauthenticated StartPeer must return UNAUTHENTICATED");
                require(call_stop_peer(*stub, "A", a_info.connection_id, a_info.incarnation).status.error_code() ==
                            grpc::StatusCode::UNAUTHENTICATED,
                        "auth-roles: unauthenticated StopPeer must return UNAUTHENTICATED");

                // Viewer: reads allowed; StartPeer / StopPeer / global Stop denied with 0 side effects.
                require(has_feature(call_ping(*stub, kViewerToken), "peer-control-v1"),
                        "auth-roles: Viewer Ping must succeed and advertise peer-control-v1");
                require(find_peer_in_list(call_list_peers(*stub, kViewerToken), "A").has_value(),
                        "auth-roles: Viewer ListPeers must succeed");
                require(call_start_peer(*stub, "B", {}, 0, kViewerToken).status.error_code() ==
                            grpc::StatusCode::PERMISSION_DENIED,
                        "auth-roles: Viewer StartPeer must return PERMISSION_DENIED");
                require(call_stop_peer(*stub, "A", a_info.connection_id, a_info.incarnation, 0, kViewerToken)
                                .status.error_code() == grpc::StatusCode::PERMISSION_DENIED,
                        "auth-roles: Viewer StopPeer must return PERMISSION_DENIED");
                require(call_global_stop(*stub, "viewer stop", kViewerToken).status.error_code() ==
                            grpc::StatusCode::PERMISSION_DENIED,
                        "auth-roles: Viewer global Stop must return PERMISSION_DENIED");
                require(tracker.count("B", "describe") == 0 && tracker.count("B", "spawn") == 0 && process_alive(a_pid),
                        "auth-roles: denied Viewer calls must cause 0 probes/spawns and leave A alive");

                // Operator: StartPeer & StopPeer allowed; global Stop denied.
                const StartPeerCallResult op_start = call_start_peer(*stub, "B", {}, 0, kOperatorToken);
                require(op_start.status.ok() && op_start.reply.connection_id() != 0,
                        "auth-roles: Operator StartPeer(B) must succeed: " + op_start.status.error_message());
                const long b_pid = read_pid_file(sub / "B.pid");
                require(process_alive(b_pid), "auth-roles: Operator-started B must be alive");

                const StopPeerCallResult op_stop = call_stop_peer(
                    *stub, "B", op_start.reply.connection_id(), op_start.reply.incarnation(), 0, kOperatorToken);
                require(op_stop.status.ok() && !op_stop.reply.forced(),
                        "auth-roles: Operator StopPeer(B) must succeed: " + op_stop.status.error_message());
                eventually([&] { return !process_alive(b_pid); }, "auth-roles: OS reap of Operator-stopped B");

                const std::int64_t a_steps_before = int_value_of(*h, "A", "step_count");
                require(call_global_stop(*stub, "operator stop", kOperatorToken).status.error_code() ==
                            grpc::StatusCode::PERMISSION_DENIED,
                        "auth-roles: Operator global Stop must return PERMISSION_DENIED");
                eventually([&] { return try_int_value(*h, "A", "step_count").value_or(0) >= a_steps_before + 2; },
                           "auth-roles: A continues stepping after denied Operator Stop");

                // Admin: global Stop allowed.
                require(call_global_stop(*stub, "admin stop", kAdminToken).status.ok(),
                        "auth-roles: Admin global Stop must succeed");
            },
            /*expect_ok=*/true, [&](std::string_view line) { addr_latch.on_line(line); });
        require(report.ok(), "auth-roles: run_file must exit cleanly after Admin Stop: " + report.message());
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
        if (part == "real_grpc_get_snapshot_late_join_settling")
        {
            real_grpc_get_snapshot_late_join_settling(ecu, helper, scratch);
        }
        else if (part == "real_grpc_reconnect_restart_and_ab_add")
        {
            real_grpc_reconnect_restart_and_ab_add(ecu, helper, scratch);
        }
        else if (part == "real_grpc_peer_control_rejections_timeout_and_scenario_exclusion")
        {
            real_grpc_peer_control_rejections_timeout_and_scenario_exclusion(ecu, helper, scratch);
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
