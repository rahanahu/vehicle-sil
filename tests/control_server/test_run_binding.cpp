// SPDX-License-Identifier: MIT
//
// The run a control server belongs to (ServerOptions::run, run_required): a call that names
// another run, or none where the run is required, is refused before it reaches the hub or the
// time, with FAILED_PRECONDITION and the reason as trailing metadata; Ping is never refused for it
// and reports the run; the check comes after the authentication and the role; the audit lines
// carry the run. Last, what the check is for: a client of an earlier run whose channel reconnects
// by itself to the next server at the same address is refused there.
#include "run_id.hpp"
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
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <set>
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

constexpr const char* kViewer = "viewer-token-0123456789";
constexpr const char* kAdmin = "admin-token-0123456789";

/// A time that counts what reaches it.
class CountingTime final : public control_grpc::TimeControl
{
public:
    std::atomic<int> changes{0};
    std::atomic<int> stops{0};

    [[nodiscard]] control_grpc::TimeView state() const override
    {
        control_grpc::TimeView v;
        v.available = true;
        v.paused = true;
        v.now = SimTime{} + 30ms;
        return v;
    }
    void pause(std::optional<SimTime>) override { ++changes; }
    void resume() override { ++changes; }
    void run_until(SimTime) override { ++changes; }
    void step(SimDuration) override { ++changes; }
    void set_speed(std::optional<double>) override { ++changes; }
    std::optional<SimTime> wait_paused(std::chrono::milliseconds) override { return SimTime{} + 30ms; }
    void stop(const std::string&) override { ++stops; }
    [[nodiscard]] std::vector<std::pair<std::string, std::string>> participants() const override { return {}; }
    [[nodiscard]] std::optional<LeftParticipant> left_participant() const override { return std::nullopt; }
};

/// An agent's link that counts the commands the hub hands it.
struct CountingLink final : control::AgentLink
{
    std::atomic<int> sent{0};
    bool send(const control::Command&) override
    {
        ++sent;
        return true;
    }
};

struct CountingPeerControl final : control_grpc::PeerControl
{
    std::atomic<int> starts{0};
    std::atomic<int> stops{0};

    control_grpc::StartPeerResult start_peer(const control_grpc::StartPeerRequest& req,
                                             const control_grpc::PeerOpContext&) override
    {
        ++starts;
        control_grpc::StartPeerResult res;
        res.peer = req.peer;
        res.connection_id = 42;
        res.incarnation = "started-1";
        return res;
    }

    control_grpc::StopPeerResult stop_peer(const control_grpc::StopPeerRequest& req,
                                           const control_grpc::PeerOpContext&) override
    {
        ++stops;
        control_grpc::StopPeerResult res;
        res.peer = req.peer;
        res.connection_id = req.connection_id;
        res.incarnation = req.incarnation.empty() ? "stopped-1" : req.incarnation;
        return res;
    }
};

struct Options
{
    std::string run;
    bool required = false;
    bool credentials = false;
    std::string listen = "127.0.0.1:0";
};

/// A control server of a run, with a peer that has a writable variable and one that is gone.
struct Server
{
    control::Hub hub;
    CountingTime time;
    std::shared_ptr<CountingLink> link = std::make_shared<CountingLink>();
    std::shared_ptr<CountingPeerControl> peer_control = std::make_shared<CountingPeerControl>();
    std::mutex mutex;
    std::vector<std::string> audit;
    std::unique_ptr<control_grpc::ControlServer> server;
    std::shared_ptr<grpc::Channel> channel;

    explicit Server(const Options& options)
    {
        control::VariableInfo level;
        level.name = "level";
        level.type = control::ValueType::Real;
        level.causality = control::Causality::Input;
        hub.agent_connected(control::PeerHello{"Engine", "e1", {level}, 16}, link);
        const auto gone = hub.agent_connected(control::PeerHello{"Gone", "g1", {level}, 16}, std::make_shared<CountingLink>());
        hub.agent_disconnected(gone);

        control_grpc::ServerOptions o;
        o.listen = options.listen;
        o.external_hub = &hub;
        o.time = &time;
        o.peer_control = peer_control;
        o.monitor_period = 0ms;
        o.run = options.run;
        o.run_required = options.required;
        if (options.credentials)
        {
            o.security.credentials = {Credential{"alice", kViewer, Role::Viewer}, Credential{"carol", kAdmin, Role::Admin}};
        }
        o.audit = [this](const std::string& line) {
            const std::lock_guard lock(mutex);
            audit.push_back(line);
        };
        server = std::make_unique<control_grpc::ControlServer>(std::move(o));
        channel = grpc::CreateChannel("127.0.0.1:" + std::to_string(server->port()), grpc::InsecureChannelCredentials());
    }

    std::vector<std::string> lines()
    {
        const std::lock_guard lock(mutex);
        return audit;
    }

    bool audited(const std::string& part)
    {
        for (const auto& line : lines())
        {
            if (line.find(part) != std::string::npos)
            {
                return true;
            }
        }
        return false;
    }

    /// Whether anything reached the hub's peers, peer control, or the time.
    bool touched() const
    {
        return time.changes != 0 || time.stops != 0 || link->sent != 0 || peer_control->starts != 0 ||
               peer_control->stops != 0;
    }
};

struct Answer
{
    grpc::Status status;
    std::string reason; ///< the trailing metadata vehicle-sil-reason ("" if none)
    std::string run;    ///< PingReply.run, for Ping
};

/// How a call is made: its token and the run it names (nullptr: none).
struct Caller
{
    const char* token = nullptr;
    const char* run = nullptr;
};

std::string reason_of(const grpc::ClientContext& context)
{
    const auto& trailing = context.GetServerTrailingMetadata();
    const auto found = trailing.find(control_grpc::kRefusalReasonKey);
    return found == trailing.end() ? std::string() : std::string(found->second.data(), found->second.size());
}

void prepare(grpc::ClientContext& context, const Caller& caller)
{
    context.set_deadline(std::chrono::system_clock::now() + unit::scaled_timeout(10s));
    if (caller.token != nullptr)
    {
        context.AddMetadata("authorization", std::string("Bearer ") + caller.token);
    }
    if (caller.run != nullptr)
    {
        context.AddMetadata(control_grpc::kRunKey, caller.run);
    }
}

using Call = std::function<Answer(const std::shared_ptr<grpc::Channel>&, const Caller&)>;

template <typename Request, typename Reply, typename F>
Call unary(F method, std::function<void(Request&)> fill = {})
{
    return [method, fill](const std::shared_ptr<grpc::Channel>& channel, const Caller& caller) {
        auto stub = v1::ControlService::NewStub(channel);
        grpc::ClientContext context;
        prepare(context, caller);
        Request request;
        if (fill)
        {
            fill(request);
        }
        Reply reply;
        Answer a;
        a.status = ((*stub).*method)(&context, request, &reply);
        a.reason = reason_of(context);
        if constexpr (std::is_same_v<Reply, v1::PingReply>)
        {
            a.run = reply.run();
        }
        return a;
    };
}

/// Every RPC of the service, with a request the server takes.
std::map<std::string, Call> calls()
{
    using S = v1::ControlService::Stub;
    std::map<std::string, Call> m;
    m["Ping"] = unary<v1::PingRequest, v1::PingReply>(&S::Ping);
    m["ListPeers"] = unary<v1::ListPeersRequest, v1::ListPeersReply>(&S::ListPeers);
    m["GetValues"] = unary<v1::GetValuesRequest, v1::GetValuesReply>(&S::GetValues, [](v1::GetValuesRequest& r) { r.set_peer("Engine"); });
    m["Write"] = unary<v1::WriteRequest, v1::WriteReply>(&S::Write, [](v1::WriteRequest& r) {
        auto* w = r.add_writes();
        w->set_peer("Engine");
        w->set_name("level");
        w->mutable_value()->set_d(1.0);
        auto* t = r.add_targets();
        t->set_peer("Engine");
        t->set_incarnation("e1");
        t->set_connection_id(1);
    });
    m["WriteBound"] = unary<v1::WriteRequest, v1::WriteReply>(&S::WriteBound, [](v1::WriteRequest& r) {
        auto* w = r.add_writes();
        w->set_peer("Engine");
        w->set_name("level");
        w->mutable_value()->set_d(1.0);
        auto* t = r.add_targets();
        t->set_peer("Engine");
        t->set_incarnation("e1");
        t->set_connection_id(1);
    });
    m["GetOperation"] = unary<v1::GetOperationRequest, v1::Operation>(&S::GetOperation);
    m["WaitOperation"] = unary<v1::WaitOperationRequest, v1::Operation>(&S::WaitOperation, [](v1::WaitOperationRequest& r) { r.set_timeout_ms(100); });
    m["ForgetPeer"] = unary<v1::ForgetPeerRequest, v1::ForgetPeerReply>(&S::ForgetPeer, [](v1::ForgetPeerRequest& r) { r.set_peer("Gone"); });
    m["PreparePeer"] = unary<v1::PreparePeerRequest, v1::PreparePeerReply>(&S::PreparePeer, [](v1::PreparePeerRequest& r) {
        r.set_resolved_path("/selected/peer.yaml");
        r.set_sha256(std::string(64, 'a'));
    });
    m["StartPeer"] = unary<v1::StartPeerRequest, v1::StartPeerReply>(&S::StartPeer, [](v1::StartPeerRequest& r) { r.set_peer("Aux"); });
    m["StopPeer"] = unary<v1::StopPeerRequest, v1::StopPeerReply>(&S::StopPeer, [](v1::StopPeerRequest& r) {
        auto* t = r.mutable_target();
        t->set_peer("Engine");
        t->set_incarnation("e1");
        t->set_connection_id(1);
    });
    m["GetTime"] = unary<v1::GetTimeRequest, v1::TimeState>(&S::GetTime);
    m["GetSnapshot"] = unary<v1::GetSnapshotRequest, v1::GetSnapshotReply>(&S::GetSnapshot);
    m["Pause"] = unary<v1::PauseRequest, v1::TimeState>(&S::Pause);
    m["Resume"] = unary<v1::ResumeRequest, v1::TimeState>(&S::Resume);
    m["RunUntil"] = unary<v1::RunUntilRequest, v1::TimeState>(&S::RunUntil, [](v1::RunUntilRequest& r) { r.set_at_ns(50'000'000); });
    m["Step"] = unary<v1::StepRequest, v1::TimeState>(&S::Step, [](v1::StepRequest& r) { r.set_duration_ns(10'000'000); });
    m["SetSpeed"] = unary<v1::SetSpeedRequest, v1::TimeState>(&S::SetSpeed);
    m["WaitPaused"] = unary<v1::WaitPausedRequest, v1::TimeState>(&S::WaitPaused, [](v1::WaitPausedRequest& r) { r.set_timeout_ms(1000); });
    m["Stop"] = unary<v1::StopRequest, v1::TimeState>(&S::Stop);
    m["GetCanSummary"] = unary<v1::GetCanSummaryRequest, v1::GetCanSummaryReply>(&S::GetCanSummary);
    m["QueryCanFrames"] = unary<v1::QueryCanFramesRequest, v1::QueryCanFramesReply>(&S::QueryCanFrames);
    m["GetCanBuckets"] = unary<v1::GetCanBucketsRequest, v1::GetCanBucketsReply>(&S::GetCanBuckets);
    m["GetCanLatest"] = unary<v1::GetCanLatestRequest, v1::GetCanLatestReply>(&S::GetCanLatest);
    m["QueryCanJ1939Messages"] =
        unary<v1::QueryCanJ1939MessagesRequest, v1::QueryCanJ1939MessagesReply>(&S::QueryCanJ1939Messages);
    m["GetCanJ1939MessageDetail"] = unary<v1::GetCanJ1939MessageDetailRequest, v1::GetCanJ1939MessageDetailReply>(
        &S::GetCanJ1939MessageDetail, [](v1::GetCanJ1939MessageDetailRequest& r) { r.set_first_seq(1); });
    m["Watch"] = [](const std::shared_ptr<grpc::Channel>& channel, const Caller& caller) {
        auto stub = v1::ControlService::NewStub(channel);
        grpc::ClientContext context;
        prepare(context, caller);
        auto reader = stub->Watch(&context, v1::WatchRequest{});
        v1::Update u;
        Answer a;
        if (reader->Read(&u))
        {
            context.TryCancel(); // served: it streams
            reader->Finish();
            return a;
        }
        a.status = reader->Finish();
        a.reason = reason_of(context);
        return a;
    };
    return m;
}

bool refused_for_run(const Answer& a, const char* reason)
{
    return a.status.error_code() == grpc::StatusCode::FAILED_PRECONDITION && a.reason == reason;
}

/// Not refused for the run (it may fail for its own reasons: no operation 0, for example).
bool not_refused_for_run(const Answer& a)
{
    return a.reason != control_grpc::kRunRequired && a.reason != control_grpc::kRunChanged;
}

} // namespace

TEST_CASE(control_server_run_table_covers_every_rpc)
{
    // A method added to the proto without a call here fails this test, so that every RPC is
    // checked for the run below.
    const auto* service = v1::PingRequest::descriptor()->file()->FindServiceByName("ControlService");
    CHECK(service != nullptr);
    const auto table = calls();
    for (int i = 0; i < service->method_count(); ++i)
    {
        CHECK(table.count(std::string(service->method(i)->name())) == 1);
    }
    CHECK_EQ(table.size(), static_cast<std::size_t>(service->method_count()));
}

TEST_CASE(control_server_run_required_refuses_every_call_without_the_run_but_ping)
{
    Server s({.run = "4f2a-1", .required = true});
    for (const auto& [method, call] : calls())
    {
        const Answer a = call(s.channel, Caller{});
        if (method == "Ping")
        {
            CHECK(a.status.ok());
            CHECK(a.run == std::string("4f2a-1"));
            continue;
        }
        if (!refused_for_run(a, control_grpc::kRunRequired))
        {
            throw unit::Failure(method + " without the run: " + std::to_string(a.status.error_code()) + " '" + a.reason + "'");
        }
        CHECK(a.status.error_message().find("send the metadata vehicle-sil-run") != std::string::npos);
    }
    CHECK(!s.touched());
}

TEST_CASE(control_server_run_refuses_every_call_for_another_run_but_ping)
{
    for (const bool required : {true, false})
    {
        Server s({.run = "4f2a-2", .required = required});
        for (const auto& [method, call] : calls())
        {
            const Answer a = call(s.channel, Caller{.run = "4f2a-1"});
            if (method == "Ping")
            {
                CHECK(a.status.ok());
                CHECK(a.run == std::string("4f2a-2"));
                continue;
            }
            if (!refused_for_run(a, control_grpc::kRunChanged))
            {
                throw unit::Failure(method + " for another run: " + std::to_string(a.status.error_code()) + " '" + a.reason + "'");
            }
            CHECK(a.status.error_message().find("the call is for the run '4f2a-1', and this control server belongs to the run '4f2a-2'") !=
                  std::string::npos);
        }
        CHECK(!s.touched());
    }
}

TEST_CASE(control_server_run_serves_the_calls_for_its_run)
{
    for (const bool required : {true, false})
    {
        Server s({.run = "4f2a-1", .required = required});
        for (const auto& [method, call] : calls())
        {
            const Answer a = call(s.channel, Caller{.run = "4f2a-1"});
            if (!not_refused_for_run(a))
            {
                throw unit::Failure(method + " for its run: refused (" + a.reason + ")");
            }
        }
        // Each changing call reached the hub or the time.
        CHECK_EQ(s.time.changes.load(), 5); // Pause, Resume, RunUntil, Step, SetSpeed
        CHECK_EQ(s.time.stops.load(), 1);
        CHECK(s.link->sent.load() >= 1); // Write
    }
}

TEST_CASE(control_server_run_optional_serves_calls_without_the_run)
{
    // run (not serve): a client that names no run is served, as before the runs had IDs.
    Server s({.run = "4f2a-1", .required = false});
    for (const auto& [method, call] : calls())
    {
        const Answer a = call(s.channel, Caller{});
        if (!not_refused_for_run(a))
        {
            throw unit::Failure(method + " without the run: refused (" + a.reason + ")");
        }
    }
    CHECK_EQ(s.time.stops.load(), 1);
}

TEST_CASE(control_server_empty_run_generates_an_immutable_id_and_enforces_matching)
{
    for (const bool required : {false, true})
    {
        Server s({.run = "", .required = required});
        const auto table = calls();
        const Answer ping1 = table.at("Ping")(s.channel, Caller{});
        const Answer ping2 = table.at("Ping")(s.channel, Caller{.run = "4f2a-1"});
        CHECK(ping1.status.ok());
        CHECK(ping2.status.ok());
        CHECK(!ping1.run.empty());
        CHECK(control_grpc::detail::is_valid_run_id(ping1.run));
        CHECK(ping1.run == ping2.run);

        const std::string auto_run = ping1.run;
        // Wrong or empty run metadata is refused on every non-Ping RPC with zero side effects.
        for (const char* wrong : {"4f2a-1", ""})
        {
            for (const auto& [method, call] : table)
            {
                const Answer a = call(s.channel, Caller{.run = wrong});
                if (method == "Ping")
                {
                    CHECK(a.status.ok());
                    CHECK(a.run == auto_run);
                    continue;
                }
                if (!refused_for_run(a, control_grpc::kRunChanged))
                {
                    throw unit::Failure(method + " with wrong run '" + wrong + "': " +
                                        std::to_string(a.status.error_code()) + " '" + a.reason + "'");
                }
            }
        }
        CHECK(!s.touched());

        // Without kRunKey: refused with kRunRequired when run_required == true; served when false.
        for (const auto& [method, call] : table)
        {
            const Answer a = call(s.channel, Caller{});
            if (method == "Ping")
            {
                CHECK(a.status.ok());
                CHECK(a.run == auto_run);
                continue;
            }
            if (required)
            {
                if (!refused_for_run(a, control_grpc::kRunRequired))
                {
                    throw unit::Failure(method + " without run when required: " +
                                        std::to_string(a.status.error_code()) + " '" + a.reason + "'");
                }
            }
            else if (!not_refused_for_run(a))
            {
                throw unit::Failure(method + " without run when optional: refused (" + a.reason + ")");
            }
        }
        if (required)
        {
            CHECK(!s.touched());
        }

        // Every RPC carrying the auto-generated run ID is served and reaches hub/time.
        const int changes_before = s.time.changes.load();
        const int stops_before = s.time.stops.load();
        const int sent_before = s.link->sent.load();
        for (const auto& [method, call] : table)
        {
            const Answer a = call(s.channel, Caller{.run = auto_run.c_str()});
            if (!not_refused_for_run(a))
            {
                throw unit::Failure(method + " with auto run: refused (" + a.reason + ")");
            }
            if (method == "Ping")
            {
                CHECK(a.run == auto_run);
            }
        }
        CHECK_EQ(s.time.changes.load() - changes_before, 5);
        CHECK_EQ(s.time.stops.load() - stops_before, 1);
        CHECK(s.link->sent.load() - sent_before >= 1);

        // Audit lines all carry the exact same auto-generated run ID.
        const auto lines = s.lines();
        CHECK(!lines.empty());
        for (const auto& line : lines)
        {
            CHECK(line.rfind("[run " + auto_run + "] anonymous@", 0) == 0);
        }
    }
}

TEST_CASE(control_server_run_every_value_of_the_metadata_must_name_the_run)
{
    Server s({.run = "4f2a-1", .required = true});
    auto stub = v1::ControlService::NewStub(s.channel);
    grpc::ClientContext context;
    prepare(context, Caller{.run = "4f2a-1"});
    context.AddMetadata(control_grpc::kRunKey, "4f2a-0");
    v1::TimeState reply;
    const auto status = stub->Stop(&context, v1::StopRequest{}, &reply);
    CHECK(status.error_code() == grpc::StatusCode::FAILED_PRECONDITION);
    CHECK(reason_of(context) == std::string(control_grpc::kRunChanged));
    CHECK(!s.touched());
}

TEST_CASE(control_server_run_is_checked_after_the_authentication_and_the_role)
{
    Server s({.run = "4f2a-2", .required = true, .credentials = true});
    const auto table = calls();
    // No token, or a wrong one: UNAUTHENTICATED, whatever the run, with no reason; and Ping does
    // not tell the run either.
    for (const char* token : {static_cast<const char*>(nullptr), "wrong-token-0123456789"})
    {
        for (const char* run : {static_cast<const char*>(nullptr), "4f2a-1", "4f2a-2"})
        {
            for (const char* method : {"Ping", "GetTime", "Stop"})
            {
                const Answer a = table.at(method)(s.channel, Caller{token, run});
                CHECK(a.status.error_code() == grpc::StatusCode::UNAUTHENTICATED);
                CHECK(a.reason == std::string());
                CHECK(a.run == std::string());
            }
        }
    }
    // A role that may not make the call: PERMISSION_DENIED, whatever the run.
    CHECK(table.at("Stop")(s.channel, Caller{kViewer, "4f2a-1"}).status.error_code() == grpc::StatusCode::PERMISSION_DENIED);
    CHECK(table.at("Stop")(s.channel, Caller{kViewer, nullptr}).status.error_code() == grpc::StatusCode::PERMISSION_DENIED);
    // One that may: the run decides.
    CHECK(refused_for_run(table.at("GetTime")(s.channel, Caller{kViewer, "4f2a-1"}), control_grpc::kRunChanged));
    CHECK(refused_for_run(table.at("Stop")(s.channel, Caller{kAdmin, "4f2a-1"}), control_grpc::kRunChanged));
    CHECK(refused_for_run(table.at("Stop")(s.channel, Caller{kAdmin, nullptr}), control_grpc::kRunRequired));
    const Answer ping = table.at("Ping")(s.channel, Caller{kViewer, "4f2a-1"});
    CHECK(ping.status.ok());
    CHECK(ping.run == std::string("4f2a-2"));
    CHECK(table.at("Stop")(s.channel, Caller{kAdmin, "4f2a-2"}).status.ok());
    CHECK_EQ(s.time.stops.load(), 1);
}

TEST_CASE(control_server_run_audit_lines_carry_the_run)
{
    Server s({.run = "4f2a-2", .required = true});
    const auto table = calls();
    CHECK(table.at("Pause")(s.channel, Caller{.run = "4f2a-2"}).status.ok());
    CHECK(refused_for_run(table.at("Resume")(s.channel, Caller{.run = "4f2a-1"}), control_grpc::kRunChanged));
    CHECK(refused_for_run(table.at("Resume")(s.channel, Caller{}), control_grpc::kRunRequired));
    const auto lines = s.lines();
    CHECK_EQ(lines.size(), static_cast<std::size_t>(3));
    for (const auto& line : lines)
    {
        CHECK(line.rfind("[run 4f2a-2] anonymous@", 0) == 0);
    }
    CHECK(s.audited(" pause: ok"));
    CHECK(s.audited(" resume: refused (run-changed, the call names run 4f2a-1)"));
    CHECK(s.audited(" resume: refused (run-required)"));

    // With an omitted run, the server auto-generates an ID and prefixes audit lines with it.
    Server plain({});
    const Answer ping = table.at("Ping")(plain.channel, Caller{});
    CHECK(ping.status.ok());
    CHECK(!ping.run.empty());
    CHECK(control_grpc::detail::is_valid_run_id(ping.run));
    CHECK(table.at("Pause")(plain.channel, Caller{}).status.ok());
    CHECK(plain.lines().size() == 1 && plain.lines()[0].rfind("[run " + ping.run + "] anonymous@", 0) == 0);
}

TEST_CASE(control_server_run_options_are_checked)
{
    const auto make = [](std::string run, bool required) {
        control_grpc::ServerOptions o;
        o.run = std::move(run);
        o.run_required = required;
        return control_grpc::ControlServer(std::move(o));
    };
    // Invalid explicit IDs are always rejected (never silently replaced), for both run_required values.
    for (const bool required : {false, true})
    {
        CHECK(unit::throws_with<std::invalid_argument>([&] { make("a run", required); }, "printable ASCII without spaces"));
        CHECK(unit::throws_with<std::invalid_argument>([&] { make(" ", required); }, "printable ASCII without spaces"));
        CHECK(unit::throws_with<std::invalid_argument>([&] { make("line\nbreak", required); }, "printable ASCII without spaces"));
        CHECK(unit::throws_with<std::invalid_argument>([&] { make(std::string("a\0b", 3), required); }, "printable ASCII without spaces"));
        CHECK(unit::throws_with<std::invalid_argument>([&] { make("\x7f", required); }, "printable ASCII without spaces"));
        CHECK(unit::throws_with<std::invalid_argument>([&] { make(std::string(1, static_cast<char>(0x80)), required); },
                                                       "printable ASCII without spaces"));
        CHECK(unit::throws_with<std::invalid_argument>([&] { make(std::string(129, 'a'), required); }, "at most 128 characters"));
    }
    // Empty run succeeds for both run_required values (ID is auto-generated before run_required applies).
    make("", false);
    make("", true);
    make(std::string(128, 'a'), true);
    make("0123456789abcdef-12", true);
}

TEST_CASE(control_server_run_an_earlier_runs_client_at_the_same_address_is_refused)
{
    // The server of run A, then that of run B at the same address (as two runs of one launcher
    // with a fixed --control address). One channel, made for A, stays: gRPC connects it again by
    // itself to B. Bound to A, it is refused there; it reached B (Ping says B's run).
    auto a = std::make_unique<Server>(Options{.run = "4f2a-1", .required = true});
    const std::string address = "127.0.0.1:" + std::to_string(a->server->port());
    const auto channel = grpc::CreateChannel(address, grpc::InsecureChannelCredentials());
    const auto table = calls();
    CHECK(table.at("GetTime")(channel, Caller{.run = "4f2a-1"}).status.ok());
    a.reset(); // the run ends: its server stops listening

    Server b({.run = "4f2a-2", .required = true, .listen = address});
    Answer stop;
    CHECK(unit::eventually(
        [&] {
            stop = table.at("Stop")(channel, Caller{.run = "4f2a-1"});
            return stop.status.error_code() != grpc::StatusCode::UNAVAILABLE;
        },
        10s, 50ms));
    CHECK(refused_for_run(stop, control_grpc::kRunChanged));
    for (const char* method : {"Write", "WriteBound", "Pause", "Step", "GetOperation", "Watch"})
    {
        CHECK(refused_for_run(table.at(method)(channel, Caller{.run = "4f2a-1"}), control_grpc::kRunChanged));
    }
    // Not bound: refused too where the run is required; Ping tells the new run.
    CHECK(refused_for_run(table.at("Stop")(channel, Caller{}), control_grpc::kRunRequired));
    const Answer ping = table.at("Ping")(channel, Caller{.run = "4f2a-1"});
    CHECK(ping.status.ok());
    CHECK(ping.run == std::string("4f2a-2"));
    CHECK(!b.touched());
    CHECK(b.audited("[run 4f2a-2] anonymous@"));
    CHECK(b.audited("stop: refused (run-changed, the call names run 4f2a-1)"));
}

TEST_CASE(control_server_auto_run_id_recreation_at_same_address_refuses_earlier_client)
{
    for (const bool required : {false, true})
    {
        auto a = std::make_unique<Server>(Options{.run = "", .required = required});
        const std::string address = "127.0.0.1:" + std::to_string(a->server->port());
        const auto channel = grpc::CreateChannel(address, grpc::InsecureChannelCredentials());
        const auto table = calls();

        const Answer ping_a = table.at("Ping")(channel, Caller{});
        CHECK(ping_a.status.ok());
        CHECK(control_grpc::detail::is_valid_run_id(ping_a.run));
        const std::string run_a = ping_a.run;
        CHECK(table.at("GetTime")(channel, Caller{.run = run_a.c_str()}).status.ok());
        a.reset(); // first server stops listening

        // New server at the exact same address with omitted run gets a distinct auto-ID.
        Server b({.run = "", .required = required, .listen = address});
        Answer stop;
        CHECK(unit::eventually(
            [&] {
                stop = table.at("Stop")(channel, Caller{.run = run_a.c_str()});
                return stop.status.error_code() != grpc::StatusCode::UNAVAILABLE;
            },
            10s, 50ms));
        CHECK(refused_for_run(stop, control_grpc::kRunChanged));
        for (const char* method : {"Write", "WriteBound", "Pause", "Step", "GetOperation", "Watch"})
        {
            CHECK(refused_for_run(table.at(method)(channel, Caller{.run = run_a.c_str()}), control_grpc::kRunChanged));
        }
        if (required)
        {
            CHECK(refused_for_run(table.at("Stop")(channel, Caller{}), control_grpc::kRunRequired));
        }
        CHECK(!b.touched());

        const Answer ping_b1 = table.at("Ping")(channel, Caller{.run = run_a.c_str()});
        const Answer ping_b2 = table.at("Ping")(channel, Caller{});
        CHECK(ping_b1.status.ok());
        CHECK(ping_b2.status.ok());
        CHECK(control_grpc::detail::is_valid_run_id(ping_b1.run));
        CHECK(ping_b1.run == ping_b2.run);
        CHECK(ping_b1.run != run_a);
        CHECK(b.audited("[run " + ping_b1.run + "] anonymous@"));
        CHECK(b.audited("stop: refused (run-changed, the call names run " + run_a + ")"));

        // Follow one step beyond the transition: a client bound to the new run succeeds.
        CHECK(table.at("Stop")(channel, Caller{.run = ping_b1.run.c_str()}).status.ok());
        CHECK_EQ(b.time.stops.load(), 1);
    }
}

TEST_CASE(control_server_auto_run_id_preserves_auth_and_role_precedence)
{
    Server s({.run = "", .required = true, .credentials = true});
    const auto table = calls();
    for (const char* token : {static_cast<const char*>(nullptr), "wrong-token-0123456789"})
    {
        for (const char* method : {"Ping", "GetTime", "Stop"})
        {
            const Answer a = table.at(method)(s.channel, Caller{token, "wrong-run"});
            CHECK(a.status.error_code() == grpc::StatusCode::UNAUTHENTICATED);
            CHECK(a.reason.empty());
            CHECK(a.run.empty());
        }
    }
    const Answer ping = table.at("Ping")(s.channel, Caller{kViewer, nullptr});
    CHECK(ping.status.ok());
    CHECK(control_grpc::detail::is_valid_run_id(ping.run));
    const std::string auto_run = ping.run;

    // Role check precedes run check.
    CHECK(table.at("Stop")(s.channel, Caller{kViewer, "wrong-run"}).status.error_code() == grpc::StatusCode::PERMISSION_DENIED);
    CHECK(table.at("Stop")(s.channel, Caller{kViewer, nullptr}).status.error_code() == grpc::StatusCode::PERMISSION_DENIED);
    CHECK(table.at("Stop")(s.channel, Caller{kViewer, auto_run.c_str()}).status.error_code() == grpc::StatusCode::PERMISSION_DENIED);

    // Authorized role hits run check, then succeeds with matching auto-ID.
    CHECK(refused_for_run(table.at("Stop")(s.channel, Caller{kAdmin, "wrong-run"}), control_grpc::kRunChanged));
    CHECK(refused_for_run(table.at("Stop")(s.channel, Caller{kAdmin, nullptr}), control_grpc::kRunRequired));
    CHECK(!s.touched());
    CHECK(table.at("Stop")(s.channel, Caller{kAdmin, auto_run.c_str()}).status.ok());
    CHECK_EQ(s.time.stops.load(), 1);
}

TEST_CASE(control_server_auto_run_id_is_unique_across_instances)
{
    const auto table = calls();
    std::set<std::string> ids;
    for (int i = 0; i < 8; ++i)
    {
        Server s({});
        const Answer ping = table.at("Ping")(s.channel, Caller{});
        CHECK(ping.status.ok());
        CHECK(control_grpc::detail::is_valid_run_id(ping.run));
        CHECK(ids.insert(ping.run).second);
    }
}

TEST_CASE(control_server_run_id_resolution_fails_when_generator_fails_or_returns_invalid)
{
    using control_grpc::detail::generate_run_id;
    using control_grpc::detail::is_valid_run_id;
    using control_grpc::detail::resolve_run_id;

    // Explicit valid ID is preserved without invoking generator.
    int calls_count = 0;
    const auto counting_gen = [&]() -> std::string {
        ++calls_count;
        return "should-not-be-used";
    };
    CHECK(resolve_run_id("explicit-1", counting_gen) == "explicit-1");
    CHECK_EQ(calls_count, 0);

    // Explicit invalid ID throws std::invalid_argument without invoking generator.
    CHECK(unit::throws_with<std::invalid_argument>([&] { static_cast<void>(resolve_run_id("bad id", counting_gen)); },
                                                   "printable ASCII without spaces"));
    CHECK_EQ(calls_count, 0);

    // Generator failure fails construction (never returns empty ID).
    CHECK(unit::throws_with<std::runtime_error>([&] { static_cast<void>(resolve_run_id("", {})); },
                                                "failed to generate run ID"));
    CHECK(unit::throws_with<std::runtime_error>(
        [&] {
            static_cast<void>(resolve_run_id("", []() -> std::string { throw std::runtime_error("entropy unavailable"); }));
        },
        "entropy unavailable"));

    // Invalid or empty generator output fails construction.
    for (const std::string& bad : {std::string(), std::string("has space"), std::string("line\nbreak"), std::string(129, 'x')})
    {
        CHECK(unit::throws_with<std::runtime_error>(
            [&] { static_cast<void>(resolve_run_id("", [&] { return bad; })); },
            "empty or invalid"));
    }

    // Default generator produces valid, non-empty, distinct IDs.
    const std::string id1 = resolve_run_id("", generate_run_id);
    const std::string id2 = resolve_run_id("", generate_run_id);
    CHECK(is_valid_run_id(id1));
    CHECK(is_valid_run_id(id2));
    CHECK(id1 != id2);
}

namespace {

/// Minimal in-process Agent + AgentLink pair wired directly to a Hub for real gRPC RPC tests.
struct DirectRpcPeer
{
    std::string participant;
    std::string incarnation;
    control::Hub& hub;
    control::Agent agent;
    double level = 0.0;
    bool lamp = false;
    control::ConnectionId connection = 0;

    struct Link final : control::AgentLink
    {
        std::mutex mutex;
        std::vector<control::Command> sent;
        bool send(const control::Command& cmd) override
        {
            const std::lock_guard lock(mutex);
            sent.push_back(cmd);
            return true;
        }
    };
    std::shared_ptr<Link> link = std::make_shared<Link>();

    DirectRpcPeer(std::string name, std::string inc, control::Hub& h) :
      participant(std::move(name)), incarnation(std::move(inc)), hub(h)
    {
        agent.input("level", &level, {.min = 0.0, .max = 100.0});
        agent.input("lamp", &lamp);
        agent.complete_schema();
    }

    control::ConnectionId connect()
    {
        link = std::make_shared<Link>();
        connection = hub.agent_connected(control::PeerHello{participant, incarnation, agent.schema(), 64}, link);
        return connection;
    }

    void pump_and_step(SimTime t)
    {
        std::vector<control::Command> cmds;
        {
            const std::lock_guard lock(link->mutex);
            cmds.swap(link->sent);
        }
        for (const auto& cmd : cmds)
        {
            const auto sr = agent.submit(cmd);
            hub.agent_submitted(connection, cmd.seq, sr);
        }
        agent.on_pre_step(t);
        agent.on_step_begin(t);
        agent.on_step_end(t);
        std::vector<control::CommandResult> results;
        agent.drain_results(results);
        for (const auto& r : results)
        {
            hub.agent_result(connection, r);
        }
        hub.agent_values(connection, agent.latest());
    }

    std::size_t received_count() const
    {
        const std::lock_guard lock(link->mutex);
        return link->sent.size();
    }
};

v1::TargetResult find_target_result(const v1::Operation& op, std::string_view peer)
{
    for (const auto& t : op.targets())
    {
        if (t.peer() == peer)
        {
            return t;
        }
    }
    throw unit::Failure("missing target result for peer " + std::string(peer));
}

} // namespace

TEST_CASE(control_server_write_bound_rejects_stale_peer_after_restart_and_continues_sibling)
{
    control::Hub hub;
    CountingTime time;
    DirectRpcPeer peer_a("A", "a1", hub);
    DirectRpcPeer old_b("B", "b1", hub);
    peer_a.level = 1.0;
    old_b.level = 10.0;
    const auto conn_a = peer_a.connect();
    const auto old_conn_b = old_b.connect();

    control_grpc::ServerOptions o;
    o.external_hub = &hub;
    o.time = &time;
    o.monitor_period = 0ms;
    o.run = "run-bound-1";
    o.run_required = true;
    control_grpc::ControlServer server(std::move(o));
    auto channel = grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()), grpc::InsecureChannelCredentials());
    auto stub = v1::ControlService::NewStub(channel);

    // Caller prepares write for A and old B from ListPeers before B restarts.
    v1::WriteRequest prepared;
    {
        auto* wa = prepared.add_writes();
        wa->set_peer("A");
        wa->set_name("level");
        wa->mutable_value()->set_d(40.0);
        auto* wb = prepared.add_writes();
        wb->set_peer("B");
        wb->set_name("level");
        wb->mutable_value()->set_d(75.0);
        auto* ta = prepared.add_targets();
        ta->set_peer("A");
        ta->set_incarnation("a1");
        ta->set_connection_id(conn_a);
        auto* tb = prepared.add_targets();
        tb->set_peer("B");
        tb->set_incarnation("b1");
        tb->set_connection_id(old_conn_b);
    }

    // B restarts under the same participant name before the RPC is sent.
    DirectRpcPeer new_b("B", "b2", hub);
    new_b.level = 12.5;
    const auto new_conn_b = new_b.connect();
    CHECK(new_conn_b != 0 && new_conn_b != old_conn_b);

    v1::WriteReply reply;
    {
        grpc::ClientContext ctx;
        prepare(ctx, Caller{.run = "run-bound-1"});
        CHECK(stub->Write(&ctx, prepared, &reply).ok());
    }
    CHECK(reply.seq() != 0);
    CHECK(reply.has_accepted_at_ns());
    CHECK_EQ(reply.accepted_at_ns(), std::chrono::duration_cast<std::chrono::nanoseconds>(30ms).count());
    CHECK(reply.has_operation());
    CHECK_EQ(reply.operation().seq(), reply.seq());
    CHECK_EQ(reply.operation().request().targets_size(), 2);

    // Immediate WriteReply.operation distinguishes A (Sent, not Applied) from old B (Invalid, 0 applied).
    {
        const auto& ta = find_target_result(reply.operation(), "A");
        CHECK(ta.status() == v1::TARGET_STATUS_SENT);
        CHECK(!ta.has_applied_writes());
        const auto& tb = find_target_result(reply.operation(), "B");
        CHECK(tb.status() == v1::TARGET_STATUS_INVALID);
        CHECK(tb.has_applied_writes() && tb.applied_writes() == 0);
        CHECK(!tb.has_failed_write());
    }
    CHECK_EQ(new_b.received_count(), std::size_t{0});
    CHECK_EQ(old_b.received_count(), std::size_t{0});

    // Step both A and new B: A applies 40, new B stays 12.5 with 0 deliveries.
    peer_a.pump_and_step(SimTime{} + 10ms);
    new_b.pump_and_step(SimTime{} + 10ms);
    {
        grpc::ClientContext ctx;
        prepare(ctx, Caller{.run = "run-bound-1"});
        v1::GetOperationRequest req;
        req.set_seq(reply.seq());
        v1::Operation op;
        CHECK(stub->GetOperation(&ctx, req, &op).ok());
        CHECK(op.done());
        CHECK(find_target_result(op, "A").status() == v1::TARGET_STATUS_APPLIED);
        CHECK(find_target_result(op, "B").status() == v1::TARGET_STATUS_INVALID);
        CHECK(find_target_result(op, "B").applied_writes() == 0);
    }
    CHECK_EQ(peer_a.level, 40.0);
    CHECK_EQ(new_b.level, 12.5);

    // Next valid write prepared for new B succeeds and GetValues exposes connection_id.
    v1::WriteRequest fresh;
    auto* wf = fresh.add_writes();
    wf->set_peer("B");
    wf->set_name("level");
    wf->mutable_value()->set_d(55.0);
    auto* tf = fresh.add_targets();
    tf->set_peer("B");
    tf->set_incarnation("b2");
    tf->set_connection_id(new_conn_b);
    v1::WriteReply fresh_reply;
    {
        grpc::ClientContext ctx;
        prepare(ctx, Caller{.run = "run-bound-1"});
        CHECK(stub->Write(&ctx, fresh, &fresh_reply).ok());
    }
    new_b.pump_and_step(SimTime{} + 20ms);
    CHECK_EQ(new_b.level, 55.0);
    {
        grpc::ClientContext ctx;
        prepare(ctx, Caller{.run = "run-bound-1"});
        v1::GetValuesRequest gv_req;
        gv_req.set_peer("B");
        v1::GetValuesReply gv_rep;
        CHECK(stub->GetValues(&ctx, gv_req, &gv_rep).ok());
        CHECK(gv_rep.has_values());
        CHECK(gv_rep.incarnation() == "b2");
        CHECK_EQ(gv_rep.connection_id(), new_conn_b);
    }
}

TEST_CASE(control_server_write_bound_same_process_reconnect_and_zero_fallback)
{
    control::Hub hub;
    DirectRpcPeer peer_b("B", "b1", hub);
    peer_b.level = 7.0;
    const auto old_conn = peer_b.connect();
    // Same incarnation reconnects -> new connection_id, same incarnation "b1".
    const auto new_conn = peer_b.connect();
    CHECK(new_conn != 0 && new_conn != old_conn);

    control_grpc::ServerOptions o;
    o.external_hub = &hub;
    o.monitor_period = 0ms;
    control_grpc::ControlServer server(std::move(o));
    auto channel = grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()), grpc::InsecureChannelCredentials());
    auto stub = v1::ControlService::NewStub(channel);

    const auto send_and_expect_invalid = [&](const std::function<void(v1::WriteRequest&)>& fill_targets) {
        v1::WriteRequest req;
        auto* w = req.add_writes();
        w->set_peer("B");
        w->set_name("level");
        w->mutable_value()->set_d(25.0);
        fill_targets(req);
        v1::WriteReply rep;
        grpc::ClientContext ctx;
        prepare(ctx, Caller{});
        CHECK(stub->Write(&ctx, req, &rep).ok());
        CHECK(!rep.has_accepted_at_ns()); // server has no TimeControl
        CHECK(rep.has_operation());
        CHECK(rep.operation().done());
        const auto& tb = find_target_result(rep.operation(), "B");
        CHECK(tb.status() == v1::TARGET_STATUS_INVALID);
        CHECK(tb.has_applied_writes() && tb.applied_writes() == 0);
        CHECK(!tb.has_failed_write());
        CHECK_EQ(peer_b.received_count(), std::size_t{0});
        CHECK_EQ(peer_b.level, 7.0);
    };

    // Stale connection_id, target-less request, missing peer key, connection_id == 0,
    // empty incarnation, and wrong incarnation must all be rejected with zero fallback.
    send_and_expect_invalid([&](v1::WriteRequest& r) {
        auto* t = r.add_targets();
        t->set_peer("B");
        t->set_incarnation("b1");
        t->set_connection_id(old_conn);
    });
    send_and_expect_invalid([](v1::WriteRequest&) {});
    send_and_expect_invalid([&](v1::WriteRequest& r) {
        auto* t = r.add_targets();
        t->set_peer("Other");
        t->set_incarnation("b1");
        t->set_connection_id(new_conn);
    });
    send_and_expect_invalid([](v1::WriteRequest& r) {
        auto* t = r.add_targets();
        t->set_peer("B");
        t->set_incarnation("b1");
        t->set_connection_id(0);
    });
    send_and_expect_invalid([&](v1::WriteRequest& r) {
        auto* t = r.add_targets();
        t->set_peer("B");
        t->set_incarnation("");
        t->set_connection_id(new_conn);
    });
    send_and_expect_invalid([&](v1::WriteRequest& r) {
        auto* t = r.add_targets();
        t->set_peer("B");
        t->set_incarnation("b-wrong");
        t->set_connection_id(new_conn);
    });

    // Empty or duplicate target peer names return INVALID_ARGUMENT.
    {
        v1::WriteRequest req;
        auto* w = req.add_writes();
        w->set_peer("B");
        w->set_name("level");
        w->mutable_value()->set_d(25.0);
        auto* t = req.add_targets();
        t->set_peer("");
        t->set_incarnation("b1");
        t->set_connection_id(new_conn);
        v1::WriteReply rep;
        grpc::ClientContext ctx;
        prepare(ctx, Caller{});
        CHECK(stub->Write(&ctx, req, &rep).error_code() == grpc::StatusCode::INVALID_ARGUMENT);
    }
    {
        v1::WriteRequest req;
        auto* w = req.add_writes();
        w->set_peer("B");
        w->set_name("level");
        w->mutable_value()->set_d(25.0);
        for (int i = 0; i < 2; ++i)
        {
            auto* t = req.add_targets();
            t->set_peer("B");
            t->set_incarnation("b1");
            t->set_connection_id(new_conn);
        }
        v1::WriteReply rep;
        grpc::ClientContext ctx;
        prepare(ctx, Caller{});
        CHECK(stub->Write(&ctx, req, &rep).error_code() == grpc::StatusCode::INVALID_ARGUMENT);
    }

    // Valid new connection succeeds.
    {
        v1::WriteRequest req;
        auto* w = req.add_writes();
        w->set_peer("B");
        w->set_name("level");
        w->mutable_value()->set_d(25.0);
        auto* t = req.add_targets();
        t->set_peer("B");
        t->set_incarnation("b1");
        t->set_connection_id(new_conn);
        v1::WriteReply rep;
        grpc::ClientContext ctx;
        prepare(ctx, Caller{});
        CHECK(stub->Write(&ctx, req, &rep).ok());
        CHECK(find_target_result(rep.operation(), "B").status() == v1::TARGET_STATUS_SENT);
    }
    peer_b.pump_and_step(SimTime{} + 10ms);
    CHECK_EQ(peer_b.level, 25.0);
}

TEST_CASE(control_server_write_acceptance_order_and_trailing_invalid_isolation)
{
    control::Hub hub;
    DirectRpcPeer peer("Engine", "e1", hub);
    const auto conn = peer.connect();

    control_grpc::ServerOptions o;
    o.external_hub = &hub;
    o.monitor_period = 0ms;
    control_grpc::ControlServer server(std::move(o));
    auto channel = grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()), grpc::InsecureChannelCredentials());
    auto stub = v1::ControlService::NewStub(channel);

    const auto write_val = [&](double val, control::ConnectionId cid) {
        v1::WriteRequest req;
        auto* w = req.add_writes();
        w->set_peer("Engine");
        w->set_name("level");
        w->mutable_value()->set_d(val);
        auto* t = req.add_targets();
        t->set_peer("Engine");
        t->set_incarnation("e1");
        t->set_connection_id(cid);
        v1::WriteReply rep;
        grpc::ClientContext ctx;
        prepare(ctx, Caller{});
        CHECK(stub->Write(&ctx, req, &rep).ok());
        return rep;
    };

    // 40 then 50, followed by an out-of-range invalid write (999) and a stale-connection invalid write:
    // common acceptance order makes 50 win, and trailing invalid ops get higher seqs without polluting value.
    const auto r1 = write_val(40.0, conn);
    const auto r2 = write_val(50.0, conn);
    const auto r3_oor = write_val(999.0, conn);     // rejected by Agent::submit() as Invalid
    const auto r4_stale = write_val(77.0, conn + 9); // rejected by Hub::write_bound() as Invalid
    CHECK(r1.seq() < r2.seq() && r2.seq() < r3_oor.seq() && r3_oor.seq() < r4_stale.seq());
    CHECK(find_target_result(r4_stale.operation(), "Engine").status() == v1::TARGET_STATUS_INVALID);

    peer.pump_and_step(SimTime{} + 10ms);
    CHECK_EQ(peer.level, 50.0);
    {
        grpc::ClientContext ctx;
        prepare(ctx, Caller{});
        v1::GetOperationRequest req;
        req.set_seq(r3_oor.seq());
        v1::Operation op;
        CHECK(stub->GetOperation(&ctx, req, &op).ok());
        CHECK(op.done());
        CHECK(find_target_result(op, "Engine").status() == v1::TARGET_STATUS_INVALID);
        CHECK(find_target_result(op, "Engine").applied_writes() == 0);
    }

    // Reverse order: 50 then 40 at the same apply opportunity -> 40 wins.
    const auto rev1 = write_val(50.0, conn);
    const auto rev2 = write_val(40.0, conn);
    CHECK(rev1.seq() < rev2.seq());
    peer.pump_and_step(SimTime{} + 20ms);
    CHECK_EQ(peer.level, 40.0);
}

TEST_CASE(control_server_write_bound_rpc_features_partial_refusal_auth_limits_and_run_binding)
{
    constexpr const char* kOperator = "operator-token-0123456789";
    control::Hub hub;
    CountingTime time;
    DirectRpcPeer peer_a("A", "a1", hub);
    DirectRpcPeer old_b("B", "b1", hub);
    peer_a.level = 2.0;
    old_b.level = 10.0;
    const auto conn_a = peer_a.connect();
    const auto old_conn_b = old_b.connect();

    std::atomic<bool> refuse_writes{false};
    control_grpc::ServerOptions o;
    o.external_hub = &hub;
    o.time = &time;
    o.monitor_period = 0ms;
    o.run = "run-wb-1";
    o.run_required = true;
    o.max_writes_per_request = 2;
    o.security.credentials = {
        Credential{"alice", kViewer, Role::Viewer},
        Credential{"bob", kOperator, Role::Operator},
        Credential{"carol", kAdmin, Role::Admin},
    };
    o.write_refusal = [&refuse_writes]() -> std::optional<control_grpc::WriteRefusal> {
        if (!refuse_writes.load(std::memory_order_acquire))
        {
            return std::nullopt;
        }
        return control_grpc::WriteRefusal{"scenario-running", "scenario active"};
    };
    control_grpc::ControlServer server(std::move(o));
    auto channel = grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()), grpc::InsecureChannelCredentials());
    auto stub = v1::ControlService::NewStub(channel);

    // PingReply.features advertises "bound-write-v1".
    {
        grpc::ClientContext ctx;
        prepare(ctx, Caller{.token = kViewer});
        v1::PingRequest req;
        req.set_text("hello");
        v1::PingReply rep;
        CHECK(stub->Ping(&ctx, req, &rep).ok());
        CHECK(rep.run() == "run-wb-1");
        CHECK(std::find(rep.features().begin(), rep.features().end(), "bound-write-v1") != rep.features().end());
    }

    const auto make_req = [](const std::vector<std::tuple<std::string, std::string, double>>& writes,
                             const std::vector<std::tuple<std::string, std::string, control::ConnectionId>>& targets) {
        v1::WriteRequest req;
        for (const auto& [peer, name, val] : writes)
        {
            auto* w = req.add_writes();
            w->set_peer(peer);
            w->set_name(name);
            w->mutable_value()->set_d(val);
        }
        for (const auto& [peer, inc, cid] : targets)
        {
            auto* t = req.add_targets();
            t->set_peer(peer);
            t->set_incarnation(inc);
            t->set_connection_id(cid);
        }
        return req;
    };

    // Auth and run-binding enforcement on WriteBound.
    {
        const auto req = make_req({{"A", "level", 5.0}}, {{"A", "a1", conn_a}});
        v1::WriteReply rep;
        {
            grpc::ClientContext ctx;
            prepare(ctx, Caller{.token = kViewer, .run = "run-wb-1"});
            CHECK(stub->WriteBound(&ctx, req, &rep).error_code() == grpc::StatusCode::PERMISSION_DENIED);
        }
        {
            grpc::ClientContext ctx;
            prepare(ctx, Caller{.token = kOperator, .run = "wrong-run"});
            CHECK(stub->WriteBound(&ctx, req, &rep).error_code() == grpc::StatusCode::FAILED_PRECONDITION);
            CHECK(reason_of(ctx) == std::string(control_grpc::kRunChanged));
        }
        {
            grpc::ClientContext ctx;
            prepare(ctx, Caller{.token = kOperator, .run = nullptr});
            CHECK(stub->WriteBound(&ctx, req, &rep).error_code() == grpc::StatusCode::FAILED_PRECONDITION);
            CHECK(reason_of(ctx) == std::string(control_grpc::kRunRequired));
        }
    }

    // Request limits on WriteBound: > max_writes_per_request and > 256-byte target strings.
    {
        const auto too_many = make_req({{"A", "level", 1.0}, {"A", "level", 2.0}, {"A", "level", 3.0}},
                                       {{"A", "a1", conn_a}});
        v1::WriteReply rep;
        grpc::ClientContext ctx;
        prepare(ctx, Caller{.token = kOperator, .run = "run-wb-1"});
        CHECK(stub->WriteBound(&ctx, too_many, &rep).error_code() == grpc::StatusCode::INVALID_ARGUMENT);
    }
    {
        const auto long_inc = make_req({{"A", "level", 1.0}}, {{"A", std::string(257, 'x'), conn_a}});
        v1::WriteReply rep;
        grpc::ClientContext ctx;
        prepare(ctx, Caller{.token = kOperator, .run = "run-wb-1"});
        CHECK(stub->WriteBound(&ctx, long_inc, &rep).error_code() == grpc::StatusCode::INVALID_ARGUMENT);
    }

    // B restarts: stale target alone returns Invalid with 0 sends.
    DirectRpcPeer new_b("B", "b2", hub);
    new_b.level = 15.0;
    const auto new_conn_b = new_b.connect();
    {
        const auto stale = make_req({{"B", "level", 80.0}}, {{"B", "b1", old_conn_b}});
        v1::WriteReply rep;
        grpc::ClientContext ctx;
        prepare(ctx, Caller{.token = kOperator, .run = "run-wb-1"});
        CHECK(stub->WriteBound(&ctx, stale, &rep).ok());
        CHECK(rep.has_operation());
        const auto tb = find_target_result(rep.operation(), "B");
        CHECK(tb.status() == v1::TARGET_STATUS_INVALID);
        CHECK(tb.has_applied_writes() && tb.applied_writes() == 0);
        CHECK(!tb.has_failed_write());
        CHECK_EQ(new_b.received_count(), std::size_t{0});
        CHECK_EQ(old_b.received_count(), std::size_t{0});
    }

    // Partial {A, old_B}: A applies, old B settles as Invalid with 0 sends.
    {
        const auto partial = make_req({{"A", "level", 44.0}, {"B", "level", 99.0}},
                                      {{"A", "a1", conn_a}, {"B", "b1", old_conn_b}});
        v1::WriteReply rep;
        grpc::ClientContext ctx;
        prepare(ctx, Caller{.token = kOperator, .run = "run-wb-1"});
        CHECK(stub->WriteBound(&ctx, partial, &rep).ok());
        CHECK(find_target_result(rep.operation(), "A").status() == v1::TARGET_STATUS_SENT);
        CHECK(find_target_result(rep.operation(), "B").status() == v1::TARGET_STATUS_INVALID);
        CHECK_EQ(new_b.received_count(), std::size_t{0});
        peer_a.pump_and_step(SimTime{} + 10ms);
        new_b.pump_and_step(SimTime{} + 10ms);
        CHECK_EQ(peer_a.level, 44.0);
        CHECK_EQ(new_b.level, 15.0);
    }

    // Valid target on new B applies via WriteBound.
    {
        const auto valid = make_req({{"B", "level", 66.0}}, {{"B", "b2", new_conn_b}});
        v1::WriteReply rep;
        grpc::ClientContext ctx;
        prepare(ctx, Caller{.token = kOperator, .run = "run-wb-1"});
        CHECK(stub->WriteBound(&ctx, valid, &rep).ok());
        CHECK(find_target_result(rep.operation(), "B").status() == v1::TARGET_STATUS_SENT);
        new_b.pump_and_step(SimTime{} + 20ms);
        CHECK_EQ(new_b.level, 66.0);
    }

    // write_refusal blocks WriteBound while Stop succeeds.
    refuse_writes.store(true, std::memory_order_release);
    {
        const auto req = make_req({{"A", "level", 12.0}}, {{"A", "a1", conn_a}});
        v1::WriteReply rep;
        grpc::ClientContext ctx;
        prepare(ctx, Caller{.token = kOperator, .run = "run-wb-1"});
        CHECK(stub->WriteBound(&ctx, req, &rep).error_code() == grpc::StatusCode::FAILED_PRECONDITION);
        CHECK(reason_of(ctx) == std::string("scenario-running"));
    }
    {
        grpc::ClientContext ctx;
        prepare(ctx, Caller{.token = kAdmin, .run = "run-wb-1"});
        v1::TimeState ts;
        CHECK(stub->Stop(&ctx, v1::StopRequest{}, &ts).ok());
        CHECK_EQ(time.stops.load(), 1);
    }
}

TEST_CASE(control_server_write_admission_serializes_accepted_at_ns_with_seq)
{
    // Race test: Thread A pauses inside TimeControl::state() returning t=10ms while virtual time
    // advances to t=20ms and Thread B submits concurrently. Serialization around admission ensures
    // seq_A < seq_B AND accepted_at_ns_A <= accepted_at_ns_B (zero inversion).
    class GatedTime final : public control_grpc::TimeControl
    {
    public:
        mutable std::mutex mutex;
        mutable std::condition_variable cv;
        bool armed = false;
        mutable int armed_calls = 0;
        mutable bool first_entered = false;
        bool release_first = false;
        SimTime current = SimTime{} + 10ms;

        [[nodiscard]] control_grpc::TimeView state() const override
        {
            SimTime observed;
            {
                std::unique_lock lk(mutex);
                observed = current;
                if (armed)
                {
                    const int call_no = ++armed_calls;
                    if (call_no == 1)
                    {
                        first_entered = true;
                        cv.notify_all();
                        cv.wait(lk, [&] { return release_first; });
                    }
                }
            }
            control_grpc::TimeView v;
            v.available = true;
            v.running = true;
            v.now = observed;
            return v;
        }
        void pause(std::optional<SimTime>) override {}
        void resume() override {}
        void run_until(SimTime) override {}
        void step(SimDuration) override {}
        void set_speed(std::optional<double>) override {}
        std::optional<SimTime> wait_paused(std::chrono::milliseconds) override { return current; }
        void stop(const std::string&) override {}
        [[nodiscard]] std::vector<std::pair<std::string, std::string>> participants() const override { return {}; }
        [[nodiscard]] std::optional<LeftParticipant> left_participant() const override { return std::nullopt; }
    };

    control::Hub hub;
    GatedTime time;
    DirectRpcPeer peer("Engine", "e1", hub);
    const auto conn = peer.connect();

    // Observe when Thread B passes guarded()'s write_refusal check while Thread A holds
    // write_admit_mutex_ inside TimeControl::state(), avoiding any wall-clock sleeps.
    std::mutex gate_mu;
    std::condition_variable gate_cv;
    bool b_entered_rpc = false;
    bool thread_a_in_state = false;

    control_grpc::ServerOptions o;
    o.external_hub = &hub;
    o.time = &time;
    o.monitor_period = 0ms;
    o.write_refusal = [&]() -> std::optional<control_grpc::WriteRefusal> {
        const std::lock_guard lk(gate_mu);
        if (thread_a_in_state && !b_entered_rpc)
        {
            b_entered_rpc = true;
            gate_cv.notify_all();
        }
        return std::nullopt;
    };
    control_grpc::ControlServer server(std::move(o));
    {
        const std::lock_guard lk(time.mutex);
        time.armed = true;
    }
    auto channel = grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()), grpc::InsecureChannelCredentials());
    auto stub = v1::ControlService::NewStub(channel);

    const auto make_write = [&](double val) {
        v1::WriteRequest req;
        auto* w = req.add_writes();
        w->set_peer("Engine");
        w->set_name("level");
        w->mutable_value()->set_d(val);
        auto* t = req.add_targets();
        t->set_peer("Engine");
        t->set_incarnation("e1");
        t->set_connection_id(conn);
        return req;
    };

    v1::WriteReply reply_a;
    grpc::Status status_a;
    std::thread thread_a([&] {
        grpc::ClientContext ctx;
        prepare(ctx, Caller{});
        status_a = stub->WriteBound(&ctx, make_write(10.0), &reply_a);
    });

    {
        std::unique_lock lk(time.mutex);
        CHECK(time.cv.wait_for(lk, unit::scaled_timeout(5s), [&] { return time.first_entered; }));
        // Advance virtual time to 20ms while Thread A is paused holding t=10ms.
        time.current = SimTime{} + 20ms;
    }
    {
        const std::lock_guard lk(gate_mu);
        thread_a_in_state = true;
    }

    v1::WriteReply reply_b;
    grpc::Status status_b;
    std::thread thread_b([&] {
        grpc::ClientContext ctx;
        prepare(ctx, Caller{});
        status_b = stub->WriteBound(&ctx, make_write(20.0), &reply_b);
    });

    // Wait deterministically until Thread B has entered the server handler (about to wait on
    // write_admit_mutex_), verify TimeControl::state() has still only been entered by Thread A,
    // then release Thread A.
    {
        std::unique_lock lk(gate_mu);
        CHECK(gate_cv.wait_for(lk, unit::scaled_timeout(5s), [&] { return b_entered_rpc; }));
    }
    {
        const std::lock_guard lk(time.mutex);
        CHECK_EQ(time.armed_calls, 1);
        time.release_first = true;
    }
    time.cv.notify_all();

    thread_a.join();
    thread_b.join();

    CHECK(status_a.ok());
    CHECK(status_b.ok());
    CHECK(reply_a.has_accepted_at_ns());
    CHECK(reply_b.has_accepted_at_ns());
    CHECK(reply_a.seq() < reply_b.seq());
    CHECK_EQ(reply_a.accepted_at_ns(), std::chrono::duration_cast<std::chrono::nanoseconds>(10ms).count());
    CHECK_EQ(reply_b.accepted_at_ns(), std::chrono::duration_cast<std::chrono::nanoseconds>(20ms).count());
    CHECK(reply_a.accepted_at_ns() <= reply_b.accepted_at_ns());
}

TEST_CASE(control_server_write_admission_rechecks_write_refusal_under_admit_lock)
{
    // If a scenario starts while Thread B is waiting on write_admit_mutex_ (having already passed
    // guarded()'s initial write_refusal check), the re-check inside write_admit_mutex_ refuses
    // Thread B with exact metadata/audit and zero sends.
    class PauseFirstTime final : public control_grpc::TimeControl
    {
    public:
        mutable std::mutex mutex;
        mutable std::condition_variable cv;
        bool armed = false;
        mutable bool entered = false;
        bool release = false;

        [[nodiscard]] control_grpc::TimeView state() const override
        {
            std::unique_lock lk(mutex);
            if (armed && !entered)
            {
                entered = true;
                cv.notify_all();
                cv.wait(lk, [&] { return release; });
            }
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
        void stop(const std::string&) override {}
        [[nodiscard]] std::vector<std::pair<std::string, std::string>> participants() const override { return {}; }
        [[nodiscard]] std::optional<LeftParticipant> left_participant() const override { return std::nullopt; }
    };

    control::Hub hub;
    PauseFirstTime time;
    DirectRpcPeer peer("Engine", "e1", hub);
    const auto conn = peer.connect();

    std::mutex gate_mu;
    std::condition_variable gate_cv;
    bool a_in_state = false;
    bool b_passed_guarded = false;
    bool refuse_now = false;

    control_grpc::ServerOptions o;
    o.external_hub = &hub;
    o.time = &time;
    o.monitor_period = 0ms;
    o.write_refusal = [&]() -> std::optional<control_grpc::WriteRefusal> {
        const std::lock_guard lk(gate_mu);
        if (refuse_now)
        {
            return control_grpc::WriteRefusal{"scenario-running", "scenario started"};
        }
        if (a_in_state && !b_passed_guarded)
        {
            b_passed_guarded = true;
            refuse_now = true; // flip immediately after Thread B passes guarded()'s check
            gate_cv.notify_all();
        }
        return std::nullopt;
    };
    control_grpc::ControlServer server(std::move(o));
    {
        const std::lock_guard lk(time.mutex);
        time.armed = true;
    }
    auto channel = grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()), grpc::InsecureChannelCredentials());
    auto stub = v1::ControlService::NewStub(channel);

    const auto make_write = [&](double val) {
        v1::WriteRequest req;
        auto* w = req.add_writes();
        w->set_peer("Engine");
        w->set_name("level");
        w->mutable_value()->set_d(val);
        auto* t = req.add_targets();
        t->set_peer("Engine");
        t->set_incarnation("e1");
        t->set_connection_id(conn);
        return req;
    };

    v1::WriteReply reply_a;
    grpc::Status status_a;
    std::thread thread_a([&] {
        grpc::ClientContext ctx;
        prepare(ctx, Caller{});
        status_a = stub->WriteBound(&ctx, make_write(10.0), &reply_a);
    });
    {
        std::unique_lock lk(time.mutex);
        CHECK(time.cv.wait_for(lk, unit::scaled_timeout(5s), [&] { return time.entered; }));
    }
    {
        const std::lock_guard lk(gate_mu);
        a_in_state = true;
    }

    v1::WriteReply reply_b;
    grpc::Status status_b;
    std::string reason_b;
    std::thread thread_b([&] {
        grpc::ClientContext ctx;
        prepare(ctx, Caller{});
        status_b = stub->WriteBound(&ctx, make_write(20.0), &reply_b);
        reason_b = reason_of(ctx);
    });
    {
        std::unique_lock lk(gate_mu);
        CHECK(gate_cv.wait_for(lk, unit::scaled_timeout(5s), [&] { return b_passed_guarded; }));
    }
    {
        const std::lock_guard lk(time.mutex);
        time.release = true;
    }
    time.cv.notify_all();
    thread_a.join();
    thread_b.join();

    CHECK(status_a.ok());
    CHECK(status_b.error_code() == grpc::StatusCode::FAILED_PRECONDITION);
    CHECK(reason_b == "scenario-running");
    CHECK_EQ(peer.received_count(), std::size_t{1});
}

TEST_CASE(control_server_write_flush_does_not_block_concurrent_admission)
{
    // Non-blocking send test: Thread A blocks inside BlockingLink::send() during flush_admitted()
    // -> Thread B's WriteBound is admitted immediately without waiting for A's send().
    struct BlockingLink final : control::AgentLink
    {
        std::mutex m;
        std::condition_variable cv;
        bool entered = false;
        bool release = false;
        std::vector<control::Command> sent;
        bool send(const control::Command& cmd) override
        {
            std::unique_lock lk(m);
            sent.push_back(cmd);
            if (!entered)
            {
                entered = true;
                cv.notify_all();
                cv.wait(lk, [&] { return release; });
            }
            return true;
        }
    };

    control::Hub hub;
    CountingTime time;
    control::VariableInfo level;
    level.name = "level";
    level.type = control::ValueType::Real;
    level.causality = control::Causality::Input;

    auto blocking_link = std::make_shared<BlockingLink>();
    auto fast_link = std::make_shared<CountingLink>();
    const auto conn_a = hub.agent_connected(control::PeerHello{"Slow", "s1", {level}, 16}, blocking_link);
    const auto conn_b = hub.agent_connected(control::PeerHello{"Fast", "f1", {level}, 16}, fast_link);

    control_grpc::ServerOptions o;
    o.external_hub = &hub;
    o.time = &time;
    o.monitor_period = 0ms;
    control_grpc::ControlServer server(std::move(o));
    auto channel = grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()), grpc::InsecureChannelCredentials());
    auto stub = v1::ControlService::NewStub(channel);

    const auto make_write = [](const std::string& peer, const std::string& inc, control::ConnectionId cid, double val) {
        v1::WriteRequest req;
        auto* w = req.add_writes();
        w->set_peer(peer);
        w->set_name("level");
        w->mutable_value()->set_d(val);
        auto* t = req.add_targets();
        t->set_peer(peer);
        t->set_incarnation(inc);
        t->set_connection_id(cid);
        return req;
    };

    v1::WriteReply reply_a;
    grpc::Status status_a;
    std::thread thread_a([&] {
        grpc::ClientContext ctx;
        prepare(ctx, Caller{});
        status_a = stub->WriteBound(&ctx, make_write("Slow", "s1", conn_a, 11.0), &reply_a);
    });

    {
        std::unique_lock lk(blocking_link->m);
        CHECK(blocking_link->cv.wait_for(lk, unit::scaled_timeout(5s), [&] { return blocking_link->entered; }));
    }

    // While Thread A is blocked inside BlockingLink::send(), Thread B's WriteBound to Fast
    // (and even a second WriteBound queued for Slow) must admit and return immediately!
    v1::WriteReply reply_fast;
    {
        grpc::ClientContext ctx;
        prepare(ctx, Caller{});
        CHECK(stub->WriteBound(&ctx, make_write("Fast", "f1", conn_b, 22.0), &reply_fast).ok());
    }
    CHECK_EQ(fast_link->sent.load(), 1);

    v1::WriteReply reply_slow2;
    {
        grpc::ClientContext ctx;
        prepare(ctx, Caller{});
        CHECK(stub->WriteBound(&ctx, make_write("Slow", "s1", conn_a, 33.0), &reply_slow2).ok());
    }
    CHECK(reply_fast.seq() < reply_slow2.seq());

    // Now release Thread A's BlockingLink::send(); Thread A drains Slow's outbox too.
    {
        const std::lock_guard lk(blocking_link->m);
        blocking_link->release = true;
    }
    blocking_link->cv.notify_all();
    thread_a.join();

    CHECK(status_a.ok());
    CHECK(reply_a.seq() < reply_fast.seq());
    {
        const std::lock_guard lk(blocking_link->m);
        CHECK_EQ(blocking_link->sent.size(), std::size_t{2});
    }
}

TEST_CASE(control_server_write_admission_keeps_time_and_hub_locks_disjoint)
{
    // Disjoint lock test: TimeControl::state() calling hub.peers() succeeds without deadlock.
    class HubQueryingTime final : public control_grpc::TimeControl
    {
    public:
        explicit HubQueryingTime(const control::Hub& hub) : hub_(hub) {}
        mutable std::atomic<std::size_t> observed_peers{0};

        [[nodiscard]] control_grpc::TimeView state() const override
        {
            observed_peers.store(hub_.peers().size(), std::memory_order_release);
            control_grpc::TimeView v;
            v.available = true;
            v.running = true;
            v.now = SimTime{} + 15ms;
            return v;
        }
        void pause(std::optional<SimTime>) override {}
        void resume() override {}
        void run_until(SimTime) override {}
        void step(SimDuration) override {}
        void set_speed(std::optional<double>) override {}
        std::optional<SimTime> wait_paused(std::chrono::milliseconds) override { return SimTime{} + 15ms; }
        void stop(const std::string&) override {}
        [[nodiscard]] std::vector<std::pair<std::string, std::string>> participants() const override { return {}; }
        [[nodiscard]] std::optional<LeftParticipant> left_participant() const override { return std::nullopt; }

    private:
        const control::Hub& hub_;
    };

    control::Hub hub;
    HubQueryingTime time(hub);
    DirectRpcPeer peer("Engine", "e1", hub);
    const auto conn = peer.connect();

    control_grpc::ServerOptions o;
    o.external_hub = &hub;
    o.time = &time;
    o.monitor_period = 0ms;
    control_grpc::ControlServer server(std::move(o));
    auto channel = grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()), grpc::InsecureChannelCredentials());
    auto stub = v1::ControlService::NewStub(channel);

    v1::WriteRequest req;
    auto* w = req.add_writes();
    w->set_peer("Engine");
    w->set_name("level");
    w->mutable_value()->set_d(42.0);
    auto* t = req.add_targets();
    t->set_peer("Engine");
    t->set_incarnation("e1");
    t->set_connection_id(conn);

    v1::WriteReply rep;
    grpc::ClientContext ctx;
    prepare(ctx, Caller{});
    CHECK(stub->WriteBound(&ctx, req, &rep).ok());
    CHECK(rep.has_accepted_at_ns());
    CHECK_EQ(rep.accepted_at_ns(), std::chrono::duration_cast<std::chrono::nanoseconds>(15ms).count());
    CHECK_EQ(time.observed_peers.load(std::memory_order_acquire), std::size_t{1});
    peer.pump_and_step(SimTime{} + 20ms);
    CHECK_EQ(peer.level, 42.0);
}
