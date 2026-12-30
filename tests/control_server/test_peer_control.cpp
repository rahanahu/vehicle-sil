// SPDX-License-Identifier: MIT
//
// ControlService individual peer StartPeer / StopPeer RPC unit tests:
// Ping.features advertisement, input validation, audit logging on every path, Admin boundary for
// last-ECU stop (PERMISSION_DENIED + admin-required), write_refusal / Refused reason propagation,
// timeout_ms + delayed completion + re-operation, client cancellation, waiting-slot exhaustion,
// and server shutdown without hanging.
#include "test_harness.hpp"

#include "vehicle_sil/control/hub.hpp"
#include "vehicle_sil/control/v1/control.grpc.pb.h"
#include "vehicle_sil/control_grpc/server.hpp"

#include <grpcpp/grpcpp.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <functional>
#include <future>
#include <memory>
#include <mutex>
#include <optional>
#include <stdexcept>
#include <string>
#include <thread>
#include <vector>

namespace {

using namespace std::chrono_literals;
using namespace vehicle_sil;
namespace v1 = vehicle_sil::control::v1;
using control_grpc::Credential;
using control_grpc::Role;
using vehicle_sil::unit::eventually;
using vehicle_sil::unit::scaled_timeout;

constexpr const char* kViewer = "viewer-token-0123456789";
constexpr const char* kOperator = "operator-token-0123456789";
constexpr const char* kAdmin = "admin-token-0123456789";

std::string reason_of(const grpc::ClientContext& context)
{
    const auto& trailing = context.GetServerTrailingMetadata();
    const auto found = trailing.find(control_grpc::kRefusalReasonKey);
    return found == trailing.end() ? std::string() : std::string(found->second.data(), found->second.size());
}

void prepare(grpc::ClientContext& context, const char* token = nullptr, const char* run = nullptr)
{
    context.set_deadline(std::chrono::system_clock::now() + scaled_timeout(15s));
    if (token != nullptr)
    {
        context.AddMetadata("authorization", std::string("Bearer ") + token);
    }
    if (run != nullptr)
    {
        context.AddMetadata(control_grpc::kRunKey, run);
    }
}

class FakeTimeControl final : public control_grpc::TimeControl
{
public:
    std::atomic<int> stops{0};

    [[nodiscard]] control_grpc::TimeView state() const override
    {
        control_grpc::TimeView v;
        v.available = true;
        v.running = true;
        v.now = SimTime{} + 10ms;
        return v;
    }
    void pause(std::optional<SimTime>) override {}
    void resume() override {}
    void run_until(SimTime) override {}
    void step(SimDuration) override {}
    void set_speed(std::optional<double>) override {}
    std::optional<SimTime> wait_paused(std::chrono::milliseconds) override { return SimTime{} + 10ms; }
    void stop(const std::string&) override { ++stops; }
    [[nodiscard]] std::vector<std::pair<std::string, std::string>> participants() const override { return {}; }
    [[nodiscard]] std::optional<LeftParticipant> left_participant() const override { return std::nullopt; }
};

class ScriptedPeerControl final : public control_grpc::PeerControl
{
public:
    using StartFn = std::function<control_grpc::StartPeerResult(const control_grpc::StartPeerRequest&,
                                                                const control_grpc::PeerOpContext&)>;
    using StopFn = std::function<control_grpc::StopPeerResult(const control_grpc::StopPeerRequest&,
                                                              const control_grpc::PeerOpContext&)>;

    std::atomic<int> prepares{0};
    control_grpc::PreparePeerResult prepare_peer(const std::string&, const std::string&, bool,
                                                  const control_grpc::PeerOpContext& ctx) override
    {
        CHECK(ctx.local_peer_authorized);
        ++prepares;
        return {control_grpc::PeerOpStatus::Ok, "Diag", "test-selection", {{"Port", {"CAN0"}}}, {}};
    }
    std::atomic<int> start_calls{0};
    std::atomic<int> stop_calls{0};
    StartFn on_start;
    StopFn on_stop;

    control_grpc::StartPeerResult start_peer(const control_grpc::StartPeerRequest& req,
                                             const control_grpc::PeerOpContext& ctx) override
    {
        start_calls.fetch_add(1, std::memory_order_relaxed);
        if (on_start)
        {
            return on_start(req, ctx);
        }
        control_grpc::StartPeerResult out;
        out.peer = req.peer;
        out.connection_id = 7;
        out.incarnation = "inc-7";
        return out;
    }

    control_grpc::StopPeerResult stop_peer(const control_grpc::StopPeerRequest& req,
                                           const control_grpc::PeerOpContext& ctx) override
    {
        stop_calls.fetch_add(1, std::memory_order_relaxed);
        if (on_stop)
        {
            return on_stop(req, ctx);
        }
        control_grpc::StopPeerResult out;
        out.peer = req.peer;
        out.connection_id = req.connection_id;
        out.incarnation = req.incarnation.empty() ? "inc-resolved" : req.incarnation;
        out.forced = false;
        return out;
    }
};

struct AuditRecorder
{
    std::mutex mutex;
    std::vector<std::string> lines;

    void add(const std::string& line)
    {
        const std::lock_guard lock(mutex);
        lines.push_back(line);
    }

    std::size_t count()
    {
        const std::lock_guard lock(mutex);
        return lines.size();
    }

    std::string last()
    {
        const std::lock_guard lock(mutex);
        return lines.empty() ? std::string() : lines.back();
    }
};

v1::StartPeerRequest local_start()
{
    v1::StartPeerRequest req;
    auto* local = req.mutable_local_definition();
    local->set_selection_id("test-selection");
    local->set_peer("Diag");
    local->set_resolved_path("/vehicle/peer.yaml");
    local->set_sha256(std::string(64, 'a'));
    auto* assignment = local->add_assignments();
    assignment->set_executable_port("Port");
    assignment->set_simulation_bus("CAN0");
    return req;
}

} // namespace

TEST_CASE(control_server_peer_control_local_definition_requires_designated_operator_and_current_run)
{
    constexpr const char* sdk = "sdk-operator-token-0123456789";
    auto pc = std::make_shared<ScriptedPeerControl>();
    struct SeenStop
    {
        bool allow_run_end = false;
        bool local_peer_authorized = false;
    };
    std::vector<SeenStop> seen_stops;
    pc->on_start = [](const control_grpc::StartPeerRequest& req, const control_grpc::PeerOpContext& ctx) {
        CHECK(ctx.local_peer_authorized == req.local_definition.has_value());
        if (req.local_definition)
        {
            const auto& d = *req.local_definition;
            CHECK(req.peer.empty());
            CHECK(d.peer == "Diag" && d.resolved_path == "/vehicle/peer.yaml" && d.sha256 == std::string(64, 'a'));
            CHECK(d.assignments.size() == 1 && d.assignments.front().executable_port == "Port" &&
                  d.assignments.front().simulation_bus == "CAN0");
        }
        else
        {
            CHECK(req.peer == "Diag");
        }
        return control_grpc::StartPeerResult{control_grpc::PeerOpStatus::Ok, "Diag", 1, "inc-1", {}};
    };
    pc->on_stop = [&](const control_grpc::StopPeerRequest& req, const control_grpc::PeerOpContext& ctx) {
        seen_stops.push_back({req.allow_run_end, ctx.local_peer_authorized});
        CHECK(!ctx.local_peer_authorized);
        return control_grpc::StopPeerResult{control_grpc::PeerOpStatus::Ok, req.peer, req.connection_id, "inc-1", false,
                                            {}};
    };
    control_grpc::ServerOptions o;
    o.monitor_period = 0ms;
    o.peer_control = pc;
    o.run = "R";
    o.gui_operator = "gui";
    o.local_peer_start_available = [] { return true; };
    o.security.credentials = {{"gui", kOperator, Role::Operator}, {"sdk", sdk, Role::Operator},
                              {"admin", kAdmin, Role::Admin}};
    control_grpc::ControlServer server(std::move(o));
    auto ch = grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()), grpc::InsecureChannelCredentials());
    auto stub = v1::ControlService::NewStub(ch);
    const auto start = [&](const v1::StartPeerRequest& req, const char* token, const char* run) {
        grpc::ClientContext ctx;
        prepare(ctx, token, run);
        v1::StartPeerReply reply;
        return stub->StartPeer(&ctx, req, &reply).error_code();
    };
    const auto local = local_start();
    const auto discover = [&](const char* token, const char* run, bool duplicate = false) {
        grpc::ClientContext ctx;
        prepare(ctx, token, run);
        if (duplicate)
        {
            ctx.AddMetadata("authorization", std::string("Bearer ") + token);
        }
        v1::PreparePeerRequest req;
        req.set_resolved_path(local.local_definition().resolved_path());
        req.set_sha256(local.local_definition().sha256());
        v1::PreparePeerReply reply;
        const auto status = stub->PreparePeer(&ctx, req, &reply);
        if (status.ok())
        {
            CHECK(reply.selection_id() == "test-selection");
            CHECK(reply.ports_size() == 1 && reply.ports(0).candidate_buses(0) == "CAN0");
        }
        return status.error_code();
    };
    CHECK(discover(sdk, "R") == grpc::StatusCode::PERMISSION_DENIED);
    CHECK(discover(kAdmin, "R") == grpc::StatusCode::PERMISSION_DENIED);
    CHECK(discover(kOperator, "previous") == grpc::StatusCode::FAILED_PRECONDITION);
    CHECK(discover(kOperator, nullptr) == grpc::StatusCode::PERMISSION_DENIED);
    CHECK(discover(kOperator, "R", true) == grpc::StatusCode::PERMISSION_DENIED);
    CHECK_EQ(pc->prepares.load(), 0);
    CHECK(discover(kOperator, "R") == grpc::StatusCode::OK);
    CHECK_EQ(pc->prepares.load(), 1);
    CHECK_EQ(pc->start_calls.load(), 0);
    CHECK(start(local, kOperator, "previous") == grpc::StatusCode::FAILED_PRECONDITION);
    CHECK(start(local, kOperator, nullptr) == grpc::StatusCode::PERMISSION_DENIED);
    CHECK(start(local, sdk, "R") == grpc::StatusCode::PERMISSION_DENIED);
    CHECK(start(local, kAdmin, "R") == grpc::StatusCode::PERMISSION_DENIED);
    auto mixed = local;
    mixed.set_peer("Diag");
    CHECK(start(mixed, kOperator, "R") == grpc::StatusCode::INVALID_ARGUMENT);
    auto invalid = local;
    invalid.mutable_local_definition()->clear_assignments();
    CHECK(start(invalid, kOperator, "R") == grpc::StatusCode::INVALID_ARGUMENT);
    invalid = local;
    invalid.mutable_local_definition()->set_sha256("stale");
    CHECK(start(invalid, kOperator, "R") == grpc::StatusCode::INVALID_ARGUMENT);
    CHECK_EQ(pc->start_calls.load(), 0);
    CHECK(start(local, kOperator, "R") == grpc::StatusCode::OK);
    CHECK_EQ(pc->start_calls.load(), 1);
    mixed.clear_local_definition();
    CHECK(start(mixed, sdk, nullptr) == grpc::StatusCode::OK);
    CHECK_EQ(pc->start_calls.load(), 2);

    // StopPeer must never receive local_peer_authorized, even from the designated gui_operator
    // on the current run with local_peer_start_available == true, nor when allow_run_end is true.
    const auto stop = [&](const char* token, const char* run) {
        grpc::ClientContext ctx;
        prepare(ctx, token, run);
        v1::StopPeerRequest req;
        req.mutable_target()->set_peer("Diag");
        req.mutable_target()->set_connection_id(1);
        req.mutable_target()->set_incarnation("inc-1");
        v1::StopPeerReply reply;
        return stub->StopPeer(&ctx, req, &reply).error_code();
    };
    CHECK_EQ(pc->stop_calls.load(), 0);
    CHECK(stop(kOperator, "R") == grpc::StatusCode::OK);
    CHECK(stop(kAdmin, "R") == grpc::StatusCode::OK);
    CHECK_EQ(pc->stop_calls.load(), 2);
    CHECK_EQ(seen_stops.size(), std::size_t{2});
    if (seen_stops.size() == 2)
    {
        CHECK(!seen_stops[0].allow_run_end);
        CHECK(!seen_stops[0].local_peer_authorized);
        CHECK(seen_stops[1].allow_run_end);
        CHECK(!seen_stops[1].local_peer_authorized);
    }
}

TEST_CASE(control_server_local_peer_ping_checks_the_caller_and_live_backend_each_time)
{
    constexpr const char* sdk = "sdk-operator-token-0123456789";
    auto pc = std::make_shared<ScriptedPeerControl>();
    control_grpc::ServerOptions options;
    options.monitor_period = 0ms;
    options.peer_control = pc;
    options.run = "R";
    options.gui_operator = "gui";
    options.security.credentials = {{"gui", kOperator, Role::Operator}, {"sdk", sdk, Role::Operator},
                                    {"admin", kAdmin, Role::Admin}};
    std::atomic<int> probes{0};
    std::atomic<bool> writable{true};
    std::atomic<bool> attached{true};
    std::atomic<bool> unavailable{false};
    options.write_refusal = [&]() -> std::optional<control_grpc::WriteRefusal> {
        ++probes;
        if (!writable)
        {
            return control_grpc::WriteRefusal{"scenario-running", "scenario active"};
        }
        return std::nullopt;
    };
    options.accepted_local_definitions = [] { return std::vector<std::string>{"receipt"}; };
    const auto ping = [](auto& stub, const char* token, const char* run) {
        grpc::ClientContext ctx;
        prepare(ctx, token, run);
        v1::PingReply reply;
        CHECK(stub->Ping(&ctx, v1::PingRequest{}, &reply).ok());
        CHECK(reply.run() == "R");
        const auto& features = reply.features();
        CHECK(std::find(features.begin(), features.end(), "peer-control-v1") != features.end());
        const bool local = std::find(features.begin(), features.end(), "local-peer-start-v1") != features.end();
        CHECK((std::find(features.begin(), features.end(), "local-peer-prepare-v1") != features.end()) == local);
        CHECK_EQ(reply.accepted_local_definitions_size(), local ? 1 : 0);
        if (local)
        {
            CHECK(reply.accepted_local_definitions(0) == "receipt");
        }
        return local;
    };
    const auto connect = [](const control_grpc::ControlServer& server) {
        return v1::ControlService::NewStub(grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()),
                                                             grpc::InsecureChannelCredentials()));
    };
    {
        control_grpc::ControlServer server(options);
        auto stub = connect(server);
        CHECK(!ping(stub, kOperator, "R"));
    }
    std::atomic<bool> stopping_probe{false};
    std::promise<void> probing;
    std::promise<void> cancelled;
    auto cancelled_event = cancelled.get_future();
    options.local_peer_start_available = [&] {
        if (stopping_probe)
        {
            probing.set_value();
            return cancelled_event.wait_for(scaled_timeout(10s)) == std::future_status::ready;
        }
        if (unavailable)
        {
            throw std::runtime_error("backend unavailable");
        }
        return attached.load();
    };
    {
        auto read_only = options;
        read_only.observe_only = control_grpc::ObserveOnly{"read-only", "read only"};
        control_grpc::ControlServer server(std::move(read_only));
        auto stub = connect(server);
        CHECK(!ping(stub, kOperator, "R"));
    }
    control_grpc::ControlServer server(std::move(options));
    auto stub = connect(server);
    CHECK(!ping(stub, kOperator, "old"));
    CHECK(!ping(stub, kOperator, nullptr));
    CHECK(!ping(stub, sdk, "R"));
    CHECK(!ping(stub, kAdmin, "R"));
    CHECK_EQ(probes.load(), 0);
    CHECK(ping(stub, kOperator, "R"));
    writable = false;
    grpc::ClientContext ctx;
    prepare(ctx, kOperator, "R");
    v1::StartPeerReply reply;
    CHECK(stub->StartPeer(&ctx, local_start(), &reply).error_code() == grpc::StatusCode::FAILED_PRECONDITION);
    CHECK(!ping(stub, kOperator, "R"));
    writable = true;
    attached = false;
    CHECK(!ping(stub, kOperator, "R"));
    attached = true;
    unavailable = true;
    CHECK(!ping(stub, kOperator, "R"));
    unavailable = false;
    CHECK(ping(stub, kOperator, "R"));
    CHECK_EQ(pc->start_calls.load(), 0);

    // Hold a positive availability result until another RPC observes server shutdown.
    std::promise<void> started;
    pc->on_start = [&](const control_grpc::StartPeerRequest&, const control_grpc::PeerOpContext& op) {
        started.set_value();
        if (eventually([&] { return op.cancelled(); }, 10s))
        {
            cancelled.set_value();
        }
        return control_grpc::StartPeerResult{control_grpc::PeerOpStatus::Cancelled, {}, 0, {}, "shutdown"};
    };
    auto pending = std::async(std::launch::async, [&] {
        grpc::ClientContext start_ctx;
        prepare(start_ctx, kOperator, "R");
        v1::StartPeerRequest req;
        req.set_peer("Registered");
        v1::StartPeerReply rep;
        return stub->StartPeer(&start_ctx, req, &rep);
    });
    CHECK(started.get_future().wait_for(scaled_timeout(10s)) == std::future_status::ready);
    stopping_probe = true;
    auto discovery = std::async(std::launch::async, [&] { return ping(stub, kOperator, "R"); });
    CHECK(probing.get_future().wait_for(scaled_timeout(10s)) == std::future_status::ready);
    server.shutdown();
    CHECK(!pending.get().ok());
    CHECK(!discovery.get());
    CHECK(cancelled_event.wait_for(0s) == std::future_status::ready);
}

TEST_CASE(control_server_peer_control_features_and_unavailable_surface)
{
    // Without peer_control: Ping omits "peer-control-v1"; StartPeer/StopPeer fail with
    // FAILED_PRECONDITION and still emit audit entries.
    AuditRecorder audit;
    control_grpc::ServerOptions o;
    o.monitor_period = 0ms;
    o.audit = [&](const std::string& line) { audit.add(line); };
    control_grpc::ControlServer server(std::move(o));
    auto channel = grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()), grpc::InsecureChannelCredentials());
    auto stub = v1::ControlService::NewStub(channel);

    {
        grpc::ClientContext ctx;
        prepare(ctx);
        v1::PingReply rep;
        CHECK(stub->Ping(&ctx, v1::PingRequest{}, &rep).ok());
        CHECK(std::find(rep.features().begin(), rep.features().end(), "bound-write-v1") != rep.features().end());
        CHECK(std::find(rep.features().begin(), rep.features().end(), "peer-control-v1") == rep.features().end());
    }
    {
        const auto before = audit.count();
        grpc::ClientContext ctx;
        prepare(ctx);
        v1::StartPeerRequest req;
        req.set_peer("Aux");
        v1::StartPeerReply rep;
        const auto st = stub->StartPeer(&ctx, req, &rep);
        CHECK(st.error_code() == grpc::StatusCode::FAILED_PRECONDITION);
        CHECK(audit.count() == before + 1);
    }
    {
        const auto before = audit.count();
        grpc::ClientContext ctx;
        prepare(ctx);
        v1::StopPeerRequest req;
        req.mutable_target()->set_peer("Engine");
        req.mutable_target()->set_connection_id(1);
        v1::StopPeerReply rep;
        const auto st = stub->StopPeer(&ctx, req, &rep);
        CHECK(st.error_code() == grpc::StatusCode::FAILED_PRECONDITION);
        CHECK(audit.count() == before + 1);
    }

    // With peer_control: Ping advertises both "bound-write-v1" and "peer-control-v1".
    auto pc = std::make_shared<ScriptedPeerControl>();
    control_grpc::ServerOptions o2;
    o2.monitor_period = 0ms;
    o2.peer_control = pc;
    control_grpc::ControlServer server2(std::move(o2));
    auto ch2 = grpc::CreateChannel("127.0.0.1:" + std::to_string(server2.port()), grpc::InsecureChannelCredentials());
    auto stub2 = v1::ControlService::NewStub(ch2);
    {
        grpc::ClientContext ctx;
        prepare(ctx);
        v1::PingReply rep;
        CHECK(stub2->Ping(&ctx, v1::PingRequest{}, &rep).ok());
        CHECK(std::find(rep.features().begin(), rep.features().end(), "bound-write-v1") != rep.features().end());
        CHECK(std::find(rep.features().begin(), rep.features().end(), "peer-control-v1") != rep.features().end());
    }
}

TEST_CASE(control_server_peer_control_input_validation_and_value_forwarding)
{
    auto pc = std::make_shared<ScriptedPeerControl>();
    AuditRecorder audit;
    control_grpc::ServerOptions o;
    o.monitor_period = 0ms;
    o.max_writes_per_request = 3;
    o.peer_control = pc;
    o.audit = [&](const std::string& line) { audit.add(line); };
    control_grpc::ControlServer server(std::move(o));
    auto ch = grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()), grpc::InsecureChannelCredentials());
    auto stub = v1::ControlService::NewStub(ch);

    const auto expect_start_invalid = [&](const v1::StartPeerRequest& req) {
        const auto before = audit.count();
        grpc::ClientContext ctx;
        prepare(ctx);
        v1::StartPeerReply rep;
        const auto st = stub->StartPeer(&ctx, req, &rep);
        CHECK(st.error_code() == grpc::StatusCode::INVALID_ARGUMENT);
        CHECK(audit.count() == before + 1);
    };
    const auto expect_stop_invalid = [&](const v1::StopPeerRequest& req) {
        const auto before = audit.count();
        grpc::ClientContext ctx;
        prepare(ctx);
        v1::StopPeerReply rep;
        const auto st = stub->StopPeer(&ctx, req, &rep);
        CHECK(st.error_code() == grpc::StatusCode::INVALID_ARGUMENT);
        CHECK(audit.count() == before + 1);
    };

    // StartPeer invalid inputs.
    expect_start_invalid(v1::StartPeerRequest{}); // empty peer
    {
        v1::StartPeerRequest req;
        req.set_peer(std::string(257, 'a'));
        expect_start_invalid(req);
    }
    {
        v1::StartPeerRequest req;
        req.set_peer("Aux");
        for (int i = 0; i < 4; ++i)
        {
            auto* in = req.add_initial_inputs();
            in->set_name("v" + std::to_string(i));
            in->mutable_value()->set_i(i);
        }
        expect_start_invalid(req); // > max_writes_per_request (3)
    }
    {
        v1::StartPeerRequest req;
        req.set_peer("Aux");
        auto* in = req.add_initial_inputs();
        in->set_name("");
        in->mutable_value()->set_b(true);
        expect_start_invalid(req); // empty input name
    }
    {
        v1::StartPeerRequest req;
        req.set_peer("Aux");
        auto* in = req.add_initial_inputs();
        in->set_name(std::string(257, 'x'));
        in->mutable_value()->set_b(true);
        expect_start_invalid(req); // input name > 256 bytes
    }
    {
        v1::StartPeerRequest req;
        req.set_peer("Aux");
        auto* a = req.add_initial_inputs();
        a->set_name("gain");
        a->mutable_value()->set_d(1.0);
        auto* b = req.add_initial_inputs();
        b->set_name("gain");
        b->mutable_value()->set_d(2.0);
        expect_start_invalid(req); // duplicate input name
    }
    {
        v1::StartPeerRequest req;
        req.set_peer("Aux");
        auto* a = req.add_initial_inputs();
        a->set_name("gain");
        // Missing value oneof.
        expect_start_invalid(req);
    }

    // StopPeer invalid inputs.
    expect_stop_invalid(v1::StopPeerRequest{}); // missing target
    {
        v1::StopPeerRequest req;
        req.mutable_target()->set_connection_id(1);
        expect_stop_invalid(req); // empty peer
    }
    {
        v1::StopPeerRequest req;
        req.mutable_target()->set_peer(std::string(257, 'p'));
        req.mutable_target()->set_connection_id(1);
        expect_stop_invalid(req); // peer > 256 bytes
    }
    {
        v1::StopPeerRequest req;
        req.mutable_target()->set_peer("Engine");
        req.mutable_target()->set_incarnation(std::string(257, 'i'));
        req.mutable_target()->set_connection_id(1);
        expect_stop_invalid(req); // incarnation > 256 bytes
    }
    {
        v1::StopPeerRequest req;
        req.mutable_target()->set_peer("Engine");
        req.mutable_target()->set_incarnation("inc-1");
        req.mutable_target()->set_connection_id(0);
        expect_stop_invalid(req); // connection_id == 0
    }

    // Zero backend invocations across all invalid requests.
    CHECK_EQ(pc->start_calls.load(), 0);
    CHECK_EQ(pc->stop_calls.load(), 0);

    // Valid StartPeer with bool/int/double inputs forwards exact typed values.
    control_grpc::StartPeerRequest seen_start;
    pc->on_start = [&](const control_grpc::StartPeerRequest& req, const control_grpc::PeerOpContext&) {
        seen_start = req;
        return control_grpc::StartPeerResult{control_grpc::PeerOpStatus::Ok, req.peer, 19, "inc-19", {}};
    };
    {
        grpc::ClientContext ctx;
        prepare(ctx);
        v1::StartPeerRequest req;
        req.set_peer("Aux");
        auto* i0 = req.add_initial_inputs();
        i0->set_name("flag");
        i0->mutable_value()->set_b(true);
        auto* i1 = req.add_initial_inputs();
        i1->set_name("mode");
        i1->mutable_value()->set_i(-5);
        auto* i2 = req.add_initial_inputs();
        i2->set_name("scale");
        i2->mutable_value()->set_d(2.5);
        v1::StartPeerReply rep;
        CHECK(stub->StartPeer(&ctx, req, &rep).ok());
        CHECK(rep.peer() == "Aux");
        CHECK_EQ(rep.connection_id(), std::uint64_t{19});
        CHECK(rep.incarnation() == "inc-19");
        CHECK(seen_start.peer == "Aux");
        CHECK_EQ(seen_start.initial_inputs.size(), std::size_t{3});
        CHECK(seen_start.initial_inputs[0].name == "flag" && std::get<bool>(seen_start.initial_inputs[0].value) == true);
        CHECK(seen_start.initial_inputs[1].name == "mode" && std::get<std::int64_t>(seen_start.initial_inputs[1].value) == -5);
        CHECK(seen_start.initial_inputs[2].name == "scale" && std::get<double>(seen_start.initial_inputs[2].value) == 2.5);
    }

    // Valid StopPeer with empty incarnation passes validation and returns resolved incarnation + forced flag.
    control_grpc::StopPeerRequest seen_stop;
    pc->on_stop = [&](const control_grpc::StopPeerRequest& req, const control_grpc::PeerOpContext&) {
        seen_stop = req;
        return control_grpc::StopPeerResult{control_grpc::PeerOpStatus::Ok, req.peer, req.connection_id, "inc-live", true, {}};
    };
    {
        grpc::ClientContext ctx;
        prepare(ctx);
        v1::StopPeerRequest req;
        req.mutable_target()->set_peer("Aux");
        req.mutable_target()->set_connection_id(19);
        // Empty incarnation allowed.
        v1::StopPeerReply rep;
        CHECK(stub->StopPeer(&ctx, req, &rep).ok());
        CHECK(seen_stop.peer == "Aux");
        CHECK_EQ(seen_stop.connection_id, std::uint64_t{19});
        CHECK(seen_stop.incarnation.empty());
        CHECK(seen_stop.allow_run_end); // unauthenticated server allows run end
        CHECK(rep.peer() == "Aux");
        CHECK_EQ(rep.connection_id(), std::uint64_t{19});
        CHECK(rep.incarnation() == "inc-live");
        CHECK(rep.forced());
    }
}

TEST_CASE(control_server_peer_control_admin_boundary_and_refusal_reasons)
{
    FakeTimeControl time;
    auto pc = std::make_shared<ScriptedPeerControl>();
    AuditRecorder audit;
    struct SeenStop
    {
        bool allow_run_end = false;
        bool local_peer_authorized = false;
    };
    std::vector<SeenStop> seen_stops;
    pc->on_stop = [&](const control_grpc::StopPeerRequest& req, const control_grpc::PeerOpContext& ctx) {
        seen_stops.push_back({req.allow_run_end, ctx.local_peer_authorized});
        CHECK(!ctx.local_peer_authorized);
        if (!req.allow_run_end)
        {
            throw control_grpc::PermissionDenied(
                "admin-required", "stopping the last live virtual ECU under a time-locked run requires admin role");
        }
        return control_grpc::StopPeerResult{control_grpc::PeerOpStatus::Ok, req.peer, req.connection_id,
                                            req.incarnation.empty() ? "inc-1" : req.incarnation, false, {}};
    };
    pc->on_start = [](const control_grpc::StartPeerRequest& req, const control_grpc::PeerOpContext&) {
        if (req.peer == "BusyPeer")
        {
            throw control_grpc::Refused("peer-op-busy", "another peer op is active");
        }
        if (req.peer == "ScenarioPeer")
        {
            throw control_grpc::Refused("scenario-running", "dynamic scenario active");
        }
        if (req.peer == "BadArgPeer")
        {
            throw std::invalid_argument("unknown initial input");
        }
        return control_grpc::StartPeerResult{control_grpc::PeerOpStatus::Ok, req.peer, 5, "inc-5", {}};
    };

    control_grpc::ServerOptions o;
    o.time = &time;
    o.peer_control = pc;
    o.monitor_period = 0ms;
    o.security.credentials = {
        Credential{"alice", kViewer, Role::Viewer},
        Credential{"bob", kOperator, Role::Operator},
        Credential{"carol", kAdmin, Role::Admin},
    };
    o.audit = [&](const std::string& line) { audit.add(line); };
    control_grpc::ControlServer server(std::move(o));
    auto ch = grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()), grpc::InsecureChannelCredentials());
    auto stub = v1::ControlService::NewStub(ch);

    // Viewer gets PERMISSION_DENIED with no refusal metadata and zero backend calls.
    {
        grpc::ClientContext ctx;
        prepare(ctx, kViewer);
        v1::StopPeerRequest req;
        req.mutable_target()->set_peer("Base");
        req.mutable_target()->set_connection_id(1);
        v1::StopPeerReply rep;
        const auto st = stub->StopPeer(&ctx, req, &rep);
        CHECK(st.error_code() == grpc::StatusCode::PERMISSION_DENIED);
        CHECK(reason_of(ctx).empty());
        CHECK_EQ(pc->stop_calls.load(), 0);
    }

    // Operator gets allow_run_end == false -> backend PermissionDenied("admin-required") maps to
    // PERMISSION_DENIED + trailing metadata "vehicle-sil-reason: admin-required" + audit line.
    {
        const auto before = audit.count();
        grpc::ClientContext ctx;
        prepare(ctx, kOperator);
        v1::StopPeerRequest req;
        req.mutable_target()->set_peer("Base");
        req.mutable_target()->set_connection_id(1);
        req.mutable_target()->set_incarnation("inc-1");
        v1::StopPeerReply rep;
        const auto st = stub->StopPeer(&ctx, req, &rep);
        CHECK(st.error_code() == grpc::StatusCode::PERMISSION_DENIED);
        CHECK(reason_of(ctx) == "admin-required");
        CHECK(audit.count() == before + 1);
        CHECK_EQ(pc->stop_calls.load(), 1);
    }

    // Admin gets allow_run_end == true -> succeeds cleanly, still without local_peer_authorized.
    {
        grpc::ClientContext ctx;
        prepare(ctx, kAdmin);
        v1::StopPeerRequest req;
        req.mutable_target()->set_peer("Base");
        req.mutable_target()->set_connection_id(1);
        req.mutable_target()->set_incarnation("inc-1");
        v1::StopPeerReply rep;
        const auto st = stub->StopPeer(&ctx, req, &rep);
        CHECK(st.ok());
        CHECK(reason_of(ctx).empty());
        CHECK(rep.peer() == "Base");
        CHECK_EQ(pc->stop_calls.load(), 2);
    }
    CHECK_EQ(seen_stops.size(), std::size_t{2});
    if (seen_stops.size() == 2)
    {
        CHECK(!seen_stops[0].allow_run_end);
        CHECK(!seen_stops[0].local_peer_authorized);
        CHECK(seen_stops[1].allow_run_end);
        CHECK(!seen_stops[1].local_peer_authorized);
    }

    // Refused and std::invalid_argument mapping.
    {
        grpc::ClientContext ctx;
        prepare(ctx, kOperator);
        v1::StartPeerRequest req;
        req.set_peer("BusyPeer");
        v1::StartPeerReply rep;
        const auto st = stub->StartPeer(&ctx, req, &rep);
        CHECK(st.error_code() == grpc::StatusCode::FAILED_PRECONDITION);
        CHECK(reason_of(ctx) == "peer-op-busy");
    }
    {
        grpc::ClientContext ctx;
        prepare(ctx, kOperator);
        v1::StartPeerRequest req;
        req.set_peer("ScenarioPeer");
        v1::StartPeerReply rep;
        const auto st = stub->StartPeer(&ctx, req, &rep);
        CHECK(st.error_code() == grpc::StatusCode::FAILED_PRECONDITION);
        CHECK(reason_of(ctx) == "scenario-running");
    }
    {
        grpc::ClientContext ctx;
        prepare(ctx, kOperator);
        v1::StartPeerRequest req;
        req.set_peer("BadArgPeer");
        v1::StartPeerReply rep;
        const auto st = stub->StartPeer(&ctx, req, &rep);
        CHECK(st.error_code() == grpc::StatusCode::INVALID_ARGUMENT);
        CHECK(reason_of(ctx).empty());
    }
}

TEST_CASE(control_server_peer_control_timeout_delayed_completion_and_reoperation)
{
    // State-machine check: StartPeer times out while the backend operation is still in flight;
    // a retry while still busy gets FAILED_PRECONDITION ("peer-op-busy"); once the delayed
    // completion finishes and clears busy, the next valid StartPeer succeeds.
    std::mutex mu;
    std::condition_variable cv;
    bool busy = false;
    bool first_entered = false;
    bool finish_delayed = false;
    std::chrono::milliseconds observed_default_wait{0};
    std::chrono::milliseconds observed_clamped_wait{0};

    auto pc = std::make_shared<ScriptedPeerControl>();
    pc->on_start = [&](const control_grpc::StartPeerRequest& req, const control_grpc::PeerOpContext& ctx) {
        if (req.peer == "CheckDefaultWait")
        {
            observed_default_wait = std::chrono::duration_cast<std::chrono::milliseconds>(
                ctx.deadline - std::chrono::steady_clock::now());
            return control_grpc::StartPeerResult{control_grpc::PeerOpStatus::Ok, req.peer, 1, "inc-1", {}};
        }
        if (req.peer == "CheckClampedWait")
        {
            observed_clamped_wait = std::chrono::duration_cast<std::chrono::milliseconds>(
                ctx.deadline - std::chrono::steady_clock::now());
            return control_grpc::StartPeerResult{control_grpc::PeerOpStatus::Ok, req.peer, 2, "inc-2", {}};
        }
        std::unique_lock lock(mu);
        if (busy)
        {
            throw control_grpc::Refused("peer-op-busy", "another individual peer operation is in progress");
        }
        if (req.peer == "SlowPeer")
        {
            busy = true;
            first_entered = true;
            cv.notify_all();
            while (!finish_delayed)
            {
                if (ctx.cancelled())
                {
                    return control_grpc::StartPeerResult{control_grpc::PeerOpStatus::Cancelled, {}, 0, {}, "cancelled"};
                }
                if (std::chrono::steady_clock::now() >= ctx.deadline)
                {
                    // Return TimedOut while leaving `busy == true` (simulating RunWatch still running).
                    return control_grpc::StartPeerResult{control_grpc::PeerOpStatus::TimedOut, {}, 0, {},
                                                         "peer start timed out"};
                }
                cv.wait_for(lock, 10ms);
            }
            busy = false;
        }
        return control_grpc::StartPeerResult{control_grpc::PeerOpStatus::Ok, req.peer, 9, "inc-9", {}};
    };

    control_grpc::ServerOptions o;
    o.monitor_period = 0ms;
    o.max_wait = 1500ms;
    o.peer_control = pc;
    control_grpc::ControlServer server(std::move(o));
    auto ch = grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()), grpc::InsecureChannelCredentials());
    auto stub = v1::ControlService::NewStub(ch);

    // 1. timeout_ms == 0 uses server max_wait; timeout_ms > max_wait clamps to max_wait.
    {
        grpc::ClientContext ctx;
        prepare(ctx);
        v1::StartPeerRequest req;
        req.set_peer("CheckDefaultWait");
        req.set_timeout_ms(0);
        v1::StartPeerReply rep;
        CHECK(stub->StartPeer(&ctx, req, &rep).ok());
        CHECK(observed_default_wait > 500ms && observed_default_wait <= 1500ms);
    }
    {
        grpc::ClientContext ctx;
        prepare(ctx);
        v1::StartPeerRequest req;
        req.set_peer("CheckClampedWait");
        req.set_timeout_ms(999999);
        v1::StartPeerReply rep;
        CHECK(stub->StartPeer(&ctx, req, &rep).ok());
        CHECK(observed_clamped_wait > 500ms && observed_clamped_wait <= 1500ms);
    }

    // 2. Short timeout hits DEADLINE_EXCEEDED while leaving backend busy.
    {
        grpc::ClientContext ctx;
        prepare(ctx);
        v1::StartPeerRequest req;
        req.set_peer("SlowPeer");
        req.set_timeout_ms(50);
        v1::StartPeerReply rep;
        const auto st = stub->StartPeer(&ctx, req, &rep);
        CHECK(st.error_code() == grpc::StatusCode::DEADLINE_EXCEEDED);
    }

    // 3. Re-operation while delayed op is still running -> FAILED_PRECONDITION + peer-op-busy.
    {
        grpc::ClientContext ctx;
        prepare(ctx);
        v1::StartPeerRequest req;
        req.set_peer("NextPeer");
        v1::StartPeerReply rep;
        const auto st = stub->StartPeer(&ctx, req, &rep);
        CHECK(st.error_code() == grpc::StatusCode::FAILED_PRECONDITION);
        CHECK(reason_of(ctx) == "peer-op-busy");
    }

    // 4. Delayed completion finishes -> clears busy -> next legitimate operation succeeds.
    {
        const std::lock_guard lock(mu);
        busy = false;
        finish_delayed = true;
        cv.notify_all();
    }
    {
        grpc::ClientContext ctx;
        prepare(ctx);
        v1::StartPeerRequest req;
        req.set_peer("NextPeer");
        v1::StartPeerReply rep;
        CHECK(stub->StartPeer(&ctx, req, &rep).ok());
        CHECK(rep.peer() == "NextPeer");
        CHECK_EQ(rep.connection_id(), std::uint64_t{9});
    }
}

TEST_CASE(control_server_peer_control_cancel_waiting_limit_global_stop_and_shutdown)
{
    FakeTimeControl time;
    std::mutex mu;
    std::condition_variable cv;
    int entered = 0;
    bool saw_cancel = false;
    bool release_all = false;

    auto pc = std::make_shared<ScriptedPeerControl>();
    pc->on_start = [&](const control_grpc::StartPeerRequest& req, const control_grpc::PeerOpContext& ctx) {
        std::unique_lock lock(mu);
        ++entered;
        cv.notify_all();
        while (!release_all)
        {
            if (ctx.cancelled())
            {
                saw_cancel = true;
                cv.notify_all();
                return control_grpc::StartPeerResult{control_grpc::PeerOpStatus::Cancelled, {}, 0, {},
                                                     "cancelled by client or shutdown"};
            }
            cv.wait_for(lock, 10ms);
        }
        return control_grpc::StartPeerResult{control_grpc::PeerOpStatus::Ok, req.peer, 1, "inc-1", {}};
    };

    AuditRecorder audit;
    control_grpc::ServerOptions o;
    o.time = &time;
    o.peer_control = pc;
    o.max_waiting_calls = 1;
    o.monitor_period = 0ms;
    o.audit = [&](const std::string& line) { audit.add(line); };
    auto server = std::make_unique<control_grpc::ControlServer>(std::move(o));
    auto ch = grpc::CreateChannel("127.0.0.1:" + std::to_string(server->port()), grpc::InsecureChannelCredentials());
    auto stub = v1::ControlService::NewStub(ch);

    // 1. Occupy the single WaitingCall slot with a blocking StartPeer.
    grpc::ClientContext blocking_ctx;
    prepare(blocking_ctx);
    auto blocking_fut = std::async(std::launch::async, [&] {
        v1::StartPeerRequest req;
        req.set_peer("Blocked");
        v1::StartPeerReply rep;
        return stub->StartPeer(&blocking_ctx, req, &rep);
    });
    CHECK(eventually([&] {
        const std::lock_guard lock(mu);
        return entered >= 1;
    }, 10s));

    // Even the default anonymous Admin cannot use a local definition. Refusal
    // must precede the waiting limit and leave the registered operation alone.
    {
        grpc::ClientContext ctx;
        prepare(ctx);
        v1::StartPeerReply rep;
        CHECK(stub->StartPeer(&ctx, local_start(), &rep).error_code() == grpc::StatusCode::PERMISSION_DENIED);
        CHECK_EQ(pc->start_calls.load(), 1);
    }
    // 2. Second StartPeer hits max_waiting_calls -> RESOURCE_EXHAUSTED + audited.
    {
        const auto before = audit.count();
        grpc::ClientContext ctx;
        prepare(ctx);
        v1::StartPeerRequest req;
        req.set_peer("Second");
        v1::StartPeerReply rep;
        const auto st = stub->StartPeer(&ctx, req, &rep);
        CHECK(st.error_code() == grpc::StatusCode::RESOURCE_EXHAUSTED);
        CHECK(audit.count() == before + 1);
    }

    // 3. Global Stop does NOT consume a WaitingCall slot and still succeeds immediately.
    {
        grpc::ClientContext ctx;
        prepare(ctx);
        v1::TimeState rep;
        CHECK(stub->Stop(&ctx, v1::StopRequest{}, &rep).ok());
        CHECK_EQ(time.stops.load(), 1);
    }

    // 4. Client TryCancel wakes the blocking StartPeer -> CANCELLED and releases the WaitingCall slot.
    blocking_ctx.TryCancel();
    CHECK(blocking_fut.wait_for(scaled_timeout(10s)) == std::future_status::ready);
    const auto cancelled_status = blocking_fut.get();
    CHECK(cancelled_status.error_code() == grpc::StatusCode::CANCELLED);
    CHECK(eventually([&] {
        const std::lock_guard lock(mu);
        return saw_cancel;
    }, 10s));

    // 5. WaitingCall slot was released: start a second blocking call and verify server->shutdown()
    //    sets op_ctx.cancelled() and returns cleanly without hanging.
    {
        const std::lock_guard lock(mu);
        saw_cancel = false;
    }
    grpc::ClientContext shutdown_ctx;
    prepare(shutdown_ctx);
    auto shutdown_call_fut = std::async(std::launch::async, [&] {
        v1::StartPeerRequest req;
        req.set_peer("DuringShutdown");
        v1::StartPeerReply rep;
        return stub->StartPeer(&shutdown_ctx, req, &rep);
    });
    CHECK(eventually([&] {
        const std::lock_guard lock(mu);
        return entered >= 2;
    }, 10s));

    auto shutdown_fut = std::async(std::launch::async, [&] { server->shutdown(); });
    CHECK(shutdown_fut.wait_for(scaled_timeout(10s)) == std::future_status::ready);
    CHECK(shutdown_call_fut.wait_for(scaled_timeout(10s)) == std::future_status::ready);
    const auto shutdown_call_status = shutdown_call_fut.get();
    CHECK(!shutdown_call_status.ok());
    CHECK(eventually([&] {
        const std::lock_guard lock(mu);
        return saw_cancel;
    }, 10s));
    server.reset();
}
