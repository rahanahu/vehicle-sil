// SPDX-License-Identifier: MIT
//
// End-to-end integration tests for mid-run individual SIL ECU lifecycle (StartPeer / StopPeer /
// same-name restart / swap) over external CAN buses backed by vehicle_sil_vector_xl_bridge on the
// fake XL driver, with a real Runner and real gRPC ControlService.
//
// usage: vehicle_sil_launch_external_can_late_join_test <test ECU> <diagnostic ECU>
//        <connect_tools dir> <scratch dir> <process helper> <part>
#include "failure_trace.hpp"
#include "launch_late_join_support.hpp"
#include "spawn_sleeper.hpp"

#include "vehicle_sil/control/v1/control.grpc.pb.h"
#include "vehicle_sil/control_grpc/server.hpp"
#include "vehicle_sil/launch/run_sink.hpp"
#include <grpcpp/grpcpp.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <exception>
#include <filesystem>
#include <fstream>
#include <functional>
#include <future>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <set>
#include <sstream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <utility>
#include <vector>

namespace {

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::launch_late_join_test;
using vehicle_sil::control::v1::ControlService;
using vehicle_sil::control::v1::GetSnapshotReply;
using vehicle_sil::control::v1::GetSnapshotRequest;
using vehicle_sil::control::v1::GetValuesReply;
using vehicle_sil::control::v1::GetValuesRequest;
using vehicle_sil::control::v1::ListPeersReply;
using vehicle_sil::control::v1::ListPeersRequest;
using vehicle_sil::control::v1::PeerInfo;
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

constexpr const char* kViewerToken = "viewer-ext-token-0123456789";
constexpr const char* kOperatorToken = "operator-ext-token-0123456789";
constexpr const char* kAdminToken = "admin-ext-token-0123456789";

// Four independent virtual CAN devices (distinct hwIndex 0..3 -> distinct device_identity) so
// multi-bus external CAN runs pass --strict without shared-device warnings.
constexpr const char* kFourDistinctVirtualChannels =
    "Virtual Channel 1,100,1,1,0,0,0,Virtual CAN;"
    "Virtual Channel 2,100,1,1,1,0,0,Virtual CAN;"
    "Virtual Channel 3,100,1,1,2,0,0,Virtual CAN;"
    "Virtual Channel 4,100,1,1,3,0,0,Virtual CAN";

struct TestPaths
{
    fs::path test_ecu;
    fs::path diagnostic_ecu;
    fs::path connect_tools;
    fs::path scratch;
    fs::path helper;
};

class ScopedEnv
{
public:
    ScopedEnv(std::string name, const std::string& value) : name_(std::move(name))
    {
        if (const char* prev = std::getenv(name_.c_str()); prev != nullptr)
        {
            previous_ = std::string(prev);
        }
        set_raw(name_, value);
    }

    ~ScopedEnv()
    {
        try
        {
            if (previous_.has_value())
            {
                set_raw(name_, *previous_);
            }
            else
            {
                unset_raw(name_);
            }
        }
        catch (...)
        {
        }
    }

    ScopedEnv(const ScopedEnv&) = delete;
    ScopedEnv& operator=(const ScopedEnv&) = delete;

private:
    static void set_raw(const std::string& name, const std::string& value)
    {
#ifdef _WIN32
        require(_putenv_s(name.c_str(), value.c_str()) == 0, "failed to set env " + name);
#else
        require(::setenv(name.c_str(), value.c_str(), 1) == 0, "failed to set env " + name);
#endif
    }

    static void unset_raw(const std::string& name)
    {
#ifdef _WIN32
        static_cast<void>(_putenv_s(name.c_str(), ""));
#else
        static_cast<void>(::unsetenv(name.c_str()));
#endif
    }

    std::string name_;
    std::optional<std::string> previous_;
};

std::string unique_device_scope(std::string_view tag)
{
    static std::atomic<std::uint64_t> counter{0};
#ifdef _WIN32
    const unsigned long pid = static_cast<unsigned long>(GetCurrentProcessId());
#else
    const unsigned long pid = static_cast<unsigned long>(::getpid());
#endif
    const auto stamp = std::chrono::steady_clock::now().time_since_epoch().count();
    return "ext-can-lj-" + std::string(tag) + "-" + std::to_string(pid) + "-" + std::to_string(stamp) + "-" +
           std::to_string(++counter);
}

fs::path write_credentials_file(const fs::path& dir)
{
    const fs::path creds = dir / "control_credentials.txt";
    write_file_atomic(creds, std::string("viewer viewer-user ") + kViewerToken + "\n" +
                                 "operator operator-user " + kOperatorToken + "\n" +
                                 "admin admin-user " + kAdminToken + "\n");
    return creds;
}

// ---- gRPC client helpers -------------------------------------------------------------------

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

std::pair<grpc::Status, GetValuesReply> call_get_values(ControlService::Stub& stub, const std::string& peer,
                                                        const std::string& token = {})
{
    grpc::ClientContext ctx;
    prepare_client_ctx(ctx, 20s, token);
    GetValuesRequest req;
    req.set_peer(peer);
    GetValuesReply rep;
    const grpc::Status st = stub.GetValues(&ctx, req, &rep);
    return {st, std::move(rep)};
}

std::pair<grpc::Status, GetSnapshotReply> call_get_snapshot(ControlService::Stub& stub,
                                                            const std::vector<std::string>& peers,
                                                            const std::string& token = {})
{
    grpc::ClientContext ctx;
    prepare_client_ctx(ctx, 20s, token);
    GetSnapshotRequest req;
    for (const auto& p : peers)
    {
        req.add_peers(p);
    }
    req.set_settle_timeout_ms(0);
    GetSnapshotReply rep;
    const grpc::Status st = stub.GetSnapshot(&ctx, req, &rep);
    return {st, std::move(rep)};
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

struct AsyncStartPeerTask
{
    std::unique_ptr<grpc::ClientContext> ctx{std::make_unique<grpc::ClientContext>()};
    std::atomic<bool> done{false};
    std::promise<StartPeerCallResult> promise;
    std::future<StartPeerCallResult> future;
    std::function<void()> on_cleanup;
    std::thread thread;

    AsyncStartPeerTask(ControlService::Stub& stub, std::string peer, std::vector<control::Write> initial_inputs,
                       std::string token, std::function<void()> cleanup = {}) :
      future(promise.get_future()),
      on_cleanup(std::move(cleanup))
    {
        prepare_client_ctx(*ctx, 60s, token);
        thread = std::thread(
            [this, &stub, peer = std::move(peer), inputs = std::move(initial_inputs), token = std::move(token)] {
                try
                {
                    StartPeerCallResult r = call_start_peer(stub, peer, inputs, 0, token, ctx.get());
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

// ---- RunEventSink capturing bridge/ECU PIDs and control server address ---------------------

class TestEventSink final : public launch::RunEventSink
{
public:
    void phase(runner::Phase) override {}

    void check(const launch::Checked&) override {}
    void command(const runner::Command&, std::string_view) override {}

    void state(const runner::RunState&) override {}

    void registry(const std::string&) override {}

    void control_server(const std::string& address, bool, bool) override
    {
        {
            const std::lock_guard lock(mu_);
            control_addr_ = address;
        }
        cv_.notify_all();
    }

    void participant(const std::string&, runner::ParticipantState) override {}
    void participant_not_started(const std::string&, const std::string&) override {}
    void participant_failed(const std::string&, std::string_view, const std::string&) override {}

    void participant_started(const std::string& name, long pid, const std::vector<std::string>&,
                             const std::string&) override
    {
        {
            const std::lock_guard lock(mu_);
            started_pids_[name].push_back(pid);
        }
        cv_.notify_all();
    }

    void participant_ended(const std::string&, const process::ExitStatus&) override {}
    void participant_manual(const std::string&, const std::vector<std::string>&, const std::string&,
                            const std::string&, const std::vector<std::pair<std::string, std::string>>&) override
    {
    }
    void control_link(const std::string&, std::string_view, std::optional<std::size_t>, std::optional<int>) override {}
    void scenario_step(const scenario::ScenarioStepRun&) override {}
    void log(const std::string&, const std::string&) override {}
    void can_status(std::string_view, const std::vector<std::string>&) override {}
    void can_batch(const std::vector<std::string>&, std::span<const runner::CapturedCanFrame>) override {}
    void can_dropped(const std::vector<std::pair<std::string, std::uint64_t>>&,
                     const std::vector<std::pair<std::string, std::uint64_t>>&) override
    {
    }
    void outside(const std::string&, std::uint64_t, std::uint64_t) override {}
    void finding(const std::string&, const config::Finding&) override {}
    void time(const runner::TimeEvent&) override {}
    [[nodiscard]] std::size_t waiting_events() const override { return 0; }

    void abort_waiters(std::string reason)
    {
        {
            const std::lock_guard lock(mu_);
            if (abort_reason_.empty())
            {
                abort_reason_ = reason.empty() ? std::string("run exited before control server started")
                                               : std::move(reason);
            }
        }
        cv_.notify_all();
    }

    std::string wait_control_addr()
    {
        std::unique_lock lock(mu_);
        require(cv_.wait_for(lock, scaled_timeout(30s),
                             [&] { return !control_addr_.empty() || !abort_reason_.empty(); }),
                "timed out waiting for control server address");
        require(!control_addr_.empty(), "run exited before control server started: " + abort_reason_);
        return control_addr_;
    }

    std::vector<long> started_pids(const std::string& name) const
    {
        const std::lock_guard lock(mu_);
        const auto it = started_pids_.find(name);
        return it == started_pids_.end() ? std::vector<long>{} : it->second;
    }

    long sole_started_pid(const std::string& name) const
    {
        const std::vector<long> pids = started_pids(name);
        require(pids.size() == 1 && pids[0] > 0,
                "expected exactly 1 started PID for " + name + ", got " + std::to_string(pids.size()));
        return pids[0];
    }

    long latest_started_pid(const std::string& name) const
    {
        const std::vector<long> pids = started_pids(name);
        require(!pids.empty() && pids.back() > 0, "expected at least 1 started PID for " + name);
        return pids.back();
    }

private:
    mutable std::mutex mu_;
    std::condition_variable cv_;
    std::string control_addr_;
    std::string abort_reason_;
    std::map<std::string, std::vector<long>> started_pids_;
};

// ---- External CAN sim.yaml and runner driver helpers ---------------------------------------

struct ExtParticipantSpec
{
    std::string name;
    fs::path executable;
    bool enabled = true;
    std::optional<bool> required{};
    std::map<std::string, std::string> network_names{};
};

void write_ext_sim_yaml(const fs::path& dir, const std::vector<std::string>& can_networks,
                        const std::vector<ExtParticipantSpec>& participants,
                        std::optional<int> time_step_ms = std::nullopt)
{
    std::ostringstream oss;
    oss << "vehicle_sil_simulation: 3\n";
    if (time_step_ms.has_value())
    {
        oss << "time_step_ms: " << *time_step_ms << "\n";
    }
    if (can_networks.empty())
    {
        oss << "networks: []\n";
    }
    else
    {
        oss << "networks:\n";
        for (const std::string& net : can_networks)
        {
            oss << "  - name: " << net << "\n"
                << "    kind: can\n";
        }
    }
    oss << "participants:\n";
    for (const ExtParticipantSpec& p : participants)
    {
        oss << "  - name: " << p.name << "\n";
        if (!p.enabled)
        {
            oss << "    enabled: false\n";
        }
        if (p.required.has_value())
        {
            oss << "    required: " << (*p.required ? "true" : "false") << "\n";
        }
        oss << "    command: [" << yaml_quote(process::shown_path(p.executable)) << "]\n";
        if (!p.network_names.empty())
        {
            oss << "    network_names:\n";
            for (const auto& [sim_net, ecu_net] : p.network_names)
            {
                oss << "      " << sim_net << ": " << ecu_net << "\n";
            }
        }
    }
    write_file_atomic(dir / "sim.yaml", oss.str());
}

launch::RunRequest make_ext_run_request(const fs::path& dir, const fs::path& connect_tools,
                                        const std::vector<config::ConnectRequest>& connect,
                                        bool strict = true, bool allow_scenarios = false,
                                        const fs::path& creds = {})
{
    launch::RunRequest req;
    req.host.config = process::shown_path(dir / "sim.yaml");
    req.host.tool_directory = connect_tools;
    req.host.log_dir = dir / "logs";
    req.host.start_timeout_ms = scaled_timeout(30s).count();
    req.host.control.emplace().listen = "127.0.0.1:0";
    if (!creds.empty())
    {
        req.host.control->credentials = process::shown_path(creds);
    }
    req.intent.connect = connect;
    req.intent.strict = strict;
    req.intent.allow_scenarios = allow_scenarios;
    if (!connect.empty())
    {
        req.intent.time_policy = config::TimePolicy::Realtime;
        req.intent.speed = std::optional<double>(1.0);
        req.intent.late_tolerance_ms = 60000;
    }
    return req;
}

struct ExtRunDriverContext
{
    runner::StopRequests& stops;
    runner::RunControls& controls;
    HubLatch& hub_latch;
    TestEventSink& sink;

    void stop() const { request_global_stop(stops, controls); }
};

template <typename DriverFn>
launch::RunReport run_ext_with_driver(const launch::RunRequest& asked, const std::string& label, DriverFn&& driver_fn,
                                      bool expect_ok = true, bool stop_on_driver_exit = true,
                                      std::function<void()> on_driver_cleanup = {})
{
    runner::StopRequests stops;
    TestEventSink sink;
    runner::RunControls::Observers ctrl_obs;
    ctrl_obs.on_phase = [&sink](runner::Phase p) { sink.phase(p); };
    ctrl_obs.on_command = [&sink](const runner::Command& c, std::string_view src) { sink.command(c, src); };
    ctrl_obs.on_state = [&sink](const runner::RunState& s) { sink.state(s); };

    runner::RunControls controls(stops, asked.intent.start_paused, std::move(ctrl_obs), /*scenario=*/false,
                                 asked.intent.allow_scenarios);
    if (asked.host.control.has_value())
    {
        controls.set_control_server(true);
    }

    HubLatch hub_latch;
    runner::RunObservers obs;
    obs.before_start = [&](const std::shared_ptr<control::Hub>& h) { hub_latch.set(h); };

    launch::RunLent lent;
    lent.controls = &controls;
    lent.events = &sink;

    std::exception_ptr driver_err;
    JoinGuard driver(
        std::thread([&] {
            try
            {
                ExtRunDriverContext dctx{stops, controls, hub_latch, sink};
                driver_fn(dctx);
                if (stop_on_driver_exit)
                {
                    request_global_stop(stops, controls);
                }
            }
            catch (...)
            {
                driver_err = std::current_exception();
                if (on_driver_cleanup)
                {
                    try
                    {
                        on_driver_cleanup();
                    }
                    catch (...)
                    {
                    }
                }
                request_global_stop(stops, controls);
            }
        }),
        [&] {
            hub_latch.abort("run exited unexpectedly");
            sink.abort_waiters("run exited unexpectedly");
            if (on_driver_cleanup)
            {
                on_driver_cleanup();
            }
            request_global_stop(stops, controls);
        });

    launch::RunReport report = launch::run_file(asked, obs, lent);
    hub_latch.abort(report.message());
    sink.abort_waiters(report.message());
    driver.join();
    if (driver_err)
    {
        std::rethrow_exception(driver_err);
    }
    if (expect_ok)
    {
        require(report.ok(), label + " run_file failed: " + report.message() +
                                 " findings=" + format_findings(report.findings));
    }
    return report;
}

// ---- CAN frame log parsing, sequence verification, and observational gap metrics -----------

struct WallHeardFrame
{
    std::int64_t wall_ns = 0;
    std::int64_t sim_ns = 0;
    std::uint32_t id = 0;
    bool extended = false;
    std::uint8_t length = 0;
    std::uint64_t raw_seq = 0;
};

std::vector<WallHeardFrame> parse_wall_hear_log(const fs::path& path)
{
    std::vector<WallHeardFrame> out;
    const std::string text = read_file_text(path);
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
        std::vector<std::string> cols;
        std::size_t pos = 0;
        while (true)
        {
            const auto comma = line.find(',', pos);
            if (comma == std::string::npos)
            {
                cols.push_back(line.substr(pos));
                break;
            }
            cols.push_back(line.substr(pos, comma - pos));
            pos = comma + 1;
        }
        require(cols.size() == 6, "malformed hear-wall-log line: " + line);
        WallHeardFrame f;
        f.wall_ns = std::stoll(cols[0]);
        f.sim_ns = std::stoll(cols[1]);
        f.id = static_cast<std::uint32_t>(std::stoul(cols[2], nullptr, 16));
        require(cols[3] == "std" || cols[3] == "ext", "unexpected format in hear-wall-log: " + line);
        f.extended = cols[3] == "ext";
        f.length = static_cast<std::uint8_t>(std::stoul(cols[4], nullptr, 10));
        f.raw_seq = std::stoull(cols[5], nullptr, 10);
        out.push_back(f);
    }
    return out;
}

constexpr std::uint64_t kSeqSanityLimit = 1'000'000ULL;

bool is_inverted_echo_seq(std::uint64_t raw_seq) noexcept
{
    const std::uint64_t inv = ~raw_seq;
    return inv >= 1 && inv < kSeqSanityLimit;
}

bool is_direct_seq(std::uint64_t raw_seq) noexcept
{
    return raw_seq >= 1 && raw_seq < kSeqSanityLimit;
}

std::size_t count_echo_frames(const fs::path& log_path, std::uint32_t id)
{
    const auto frames = parse_wall_hear_log(log_path);
    std::size_t n = 0;
    for (const auto& f : frames)
    {
        if (f.id == id && is_inverted_echo_seq(f.raw_seq))
        {
            ++n;
        }
    }
    return n;
}

std::size_t count_direct_frames(const fs::path& log_path, std::uint32_t id)
{
    const auto frames = parse_wall_hear_log(log_path);
    std::size_t n = 0;
    for (const auto& f : frames)
    {
        if (f.id == id && is_direct_seq(f.raw_seq))
        {
            ++n;
        }
    }
    return n;
}

bool log_has_id(const fs::path& log_path, std::uint32_t id)
{
    const auto frames = parse_wall_hear_log(log_path);
    return std::any_of(frames.begin(), frames.end(), [id](const WallHeardFrame& f) { return f.id == id; });
}

void verify_echo_stream(const std::vector<WallHeardFrame>& frames, std::uint32_t expected_echo_id,
                        const std::set<std::uint32_t>& allowed_ids, std::size_t min_echoes, const std::string& label)
{
    std::vector<std::uint64_t> echo_seqs;
    for (const auto& f : frames)
    {
        require(allowed_ids.count(f.id) != 0,
                label + ": unexpected cross-bus CAN ID 0x" +
                    ([&] {
                        std::ostringstream s;
                        s << std::hex << f.id;
                        return s.str();
                    })());
        if (f.id == expected_echo_id && is_inverted_echo_seq(f.raw_seq))
        {
            echo_seqs.push_back(~f.raw_seq);
        }
    }
    require(echo_seqs.size() >= min_echoes,
            label + ": expected at least " + std::to_string(min_echoes) + " echoed frames, got " +
                std::to_string(echo_seqs.size()));
    for (std::size_t i = 1; i < echo_seqs.size(); ++i)
    {
        require(echo_seqs[i] == echo_seqs[i - 1] + 1,
                label + ": echo sequence discontinuity/duplicate at index " + std::to_string(i) + " (prev=" +
                    std::to_string(echo_seqs[i - 1]) + ", curr=" + std::to_string(echo_seqs[i]) + ")");
    }
}

void verify_direct_stream(const std::vector<WallHeardFrame>& frames, std::uint32_t expected_id,
                          const std::set<std::uint32_t>& allowed_ids, std::size_t min_frames, const std::string& label)
{
    std::vector<std::uint64_t> seqs;
    for (const auto& f : frames)
    {
        require(allowed_ids.count(f.id) != 0, label + ": unexpected CAN ID on bus");
        if (f.id == expected_id && is_direct_seq(f.raw_seq))
        {
            seqs.push_back(f.raw_seq);
        }
    }
    require(seqs.size() >= min_frames,
            label + ": expected at least " + std::to_string(min_frames) + " direct frames, got " +
                std::to_string(seqs.size()));
    for (std::size_t i = 1; i < seqs.size(); ++i)
    {
        require(seqs[i] == seqs[i - 1] + 1,
                label + ": direct sequence discontinuity/duplicate at index " + std::to_string(i) + " (prev=" +
                    std::to_string(seqs[i - 1]) + ", curr=" + std::to_string(seqs[i]) + ")");
    }
}

void log_observational_gap_metrics(const std::vector<WallHeardFrame>& frames, std::uint32_t echo_id,
                                   std::int64_t window_start_wall_ns, std::int64_t window_end_wall_ns,
                                   const std::string& label)
{
    std::vector<double> wall_gaps_ms;
    std::vector<double> sim_gaps_ms;
    std::optional<WallHeardFrame> prev;
    for (const auto& f : frames)
    {
        if (f.id != echo_id || !is_inverted_echo_seq(f.raw_seq))
        {
            continue;
        }
        if (f.wall_ns < window_start_wall_ns || f.wall_ns > window_end_wall_ns)
        {
            prev = f;
            continue;
        }
        if (prev.has_value() && prev->wall_ns >= window_start_wall_ns)
        {
            wall_gaps_ms.push_back(static_cast<double>(f.wall_ns - prev->wall_ns) / 1e6);
            sim_gaps_ms.push_back(static_cast<double>(f.sim_ns - prev->sim_ns) / 1e6);
        }
        prev = f;
    }
    if (wall_gaps_ms.empty())
    {
        std::fprintf(stderr, "[metrics] %s: count=0\n", label.c_str());
        return;
    }
    std::sort(wall_gaps_ms.begin(), wall_gaps_ms.end());
    const double min_wall = wall_gaps_ms.front();
    const double max_wall = wall_gaps_ms.back();
    const double p95_wall = wall_gaps_ms[static_cast<std::size_t>((wall_gaps_ms.size() - 1) * 95 / 100)];
    const double max_sim = *std::max_element(sim_gaps_ms.begin(), sim_gaps_ms.end());
    std::fprintf(stderr,
                 "[metrics] %s: gaps=%zu wall_gap_ms(min=%.2f,p95=%.2f,max=%.2f) max_sim_gap_ms=%.2f\n",
                 label.c_str(), wall_gaps_ms.size(), min_wall, p95_wall, max_wall, max_sim);
}

void verify_outside_roundtrip(const launch::RunReport& report, const std::vector<std::string>& expected_nets,
                              const std::string& label)
{
    require(report.run.has_value(), label + ": missing RunOutcome");
    require(report.run->outside.size() == expected_nets.size(),
            label + ": expected " + std::to_string(expected_nets.size()) + " outside entries, got " +
                std::to_string(report.run->outside.size()));
    for (const std::string& net : expected_nets)
    {
        const auto it = std::find_if(report.run->outside.begin(), report.run->outside.end(),
                                     [&](const runner::RunOutside& o) { return o.network == net; });
        require(it != report.run->outside.end(), label + ": missing outside entry for " + net);
        require(it->to_outside.has_value() && *it->to_outside > 0 && it->from_outside.has_value() &&
                    *it->from_outside > 0,
                label + ": expected positive bidirectional counts on " + net);
    }
}

void verify_bridges_unchanged(const TestEventSink& sink, const std::map<std::string, long>& expected_pids,
                              const std::string& label)
{
    for (const auto& [bridge_name, expected_pid] : expected_pids)
    {
        const long current_pid = sink.sole_started_pid(bridge_name);
        require(current_pid == expected_pid && process_alive(expected_pid),
                label + ": bridge " + bridge_name + " PID changed or died");
    }
}

// ============================================================================================
// Part 1: 1-bus control (add/stop/restart, initial input modes, stale rejection, swap A)
//         + 2-bus subset-bus & independent-bus same CAN ID
// ============================================================================================
void multi_bus_add_restart_swap_and_initial_inputs(const TestPaths& paths)
{
    const ScopedEnv env_channels("VEHICLE_SIL_FAKE_XL_CHANNELS", kFourDistinctVirtualChannels);
    const ScopedEnv env_echo("VEHICLE_SIL_FAKE_XL_ECHO", "0,1,2,3");

    // ------------------------------------------------------------------------
    // 1A. 1-bus external CAN control:
    //     Start A on CAN0=virtual:1 -> StartPeer(B) -> WriteBound mutate B.u ->
    //     StopPeer(B) -> restart B (reset mode -> u-init 15, stale WriteBound &
    //     StopPeer rejected) -> stop & restart B (explicit override u=77 one-shot,
    //     invalid out-of-range cap=150 rejected with 0 spawns) ->
    //     swap A (StopPeer(A) while B continues -> StartPeer(A)).
    // ------------------------------------------------------------------------
    {
        const ScopedEnv env_scope("VEHICLE_SIL_FAKE_DEVICE_SCOPE", unique_device_scope("1bus"));
        const TempDir sub_dir(paths.scratch, "ext_1bus_control");
        const fs::path& sub = sub_dir.path;
        InvocationTracker tracker(sub / "invocations");
        tracker.enable_in(sub);

        const fs::path a_log1 = sub / "A_can0_gen1.csv";
        const fs::path a_log2 = sub / "A_can0_gen2.csv";
        const fs::path b_log_persist = sub / "B_can0_swap.csv";
        const fs::path b_u_marker = sub / "B_u_writes.txt";

        write_file_atomic(sub / "A.behaviour",
                          "pid\nstep-variables\nrange-variables\ntalk-id CAN0 0x101 std 8\n"
                          "hear-wall-log CAN0 " +
                              process::shown_path(a_log1) + "\n");
        write_file_atomic(sub / "B.behaviour",
                          "pid\nstep-variables\nrange-variables\nu-init 15\ntalk-id CAN0 0x201 std 8\n");
        write_ext_sim_yaml(sub, {"CAN0"},
                           {{.name = "A", .executable = paths.test_ecu, .enabled = true},
                            {.name = "B", .executable = paths.test_ecu, .enabled = false}});

        const launch::RunRequest asked =
            make_ext_run_request(sub, paths.connect_tools, {{"CAN0", "virtual:1"}}, /*strict=*/true);

        const launch::RunReport report = run_ext_with_driver(
            asked, "1bus-control",
            [&](ExtRunDriverContext& dctx) {
                const std::shared_ptr<control::Hub> h = dctx.hub_latch.wait();
                auto channel = grpc::CreateChannel(dctx.sink.wait_control_addr(), grpc::InsecureChannelCredentials());
                auto stub = ControlService::NewStub(channel);

                const PingReply ping = call_ping(*stub);
                require(has_feature(ping, "bound-write-v1") && has_feature(ping, "peer-control-v1"),
                        "1bus: Ping must advertise bound-write-v1 and peer-control-v1");

                const std::map<std::string, long> bridge_pids{{"bridge.CAN0", dctx.sink.sole_started_pid("bridge.CAN0")}};
                eventually([&] { return count_echo_frames(a_log1, 0x101u) >= 8; },
                           "1bus: A initial echoed CAN0 frames");

                const control::PeerInfo a1 = connected_peer_of(*h, "A");
                const long a1_pid = read_pid_file(sub / "A.pid");
                const std::uint64_t a1_gen = peer_generation_of(*h, "A", a1.connection_id, a1.incarnation);
                require(tracker.count("B", "spawn") == 0, "1bus: standby B must have 0 spawns at start");

                // Add B mid-run (initial default mode: u-init 15, u_writes == 0).
                const std::size_t a_before_add = count_echo_frames(a_log1, 0x101u);
                const StartPeerCallResult b_start1 = call_start_peer(*stub, "B");
                require(b_start1.status.ok(), "1bus: StartPeer(B) #1 failed: " + b_start1.status.error_message());
                const std::uint64_t b1_conn = b_start1.reply.connection_id();
                const std::string b1_inc = b_start1.reply.incarnation();
                const long b1_pid = read_pid_file(sub / "B.pid");
                require(b1_conn != 0 && !b1_inc.empty() && process_alive(b1_pid), "1bus: invalid B #1 identity/PID");

                eventually(
                    [&] {
                        return try_int_value(*h, "B", "step_count").value_or(0) >= 3 &&
                               count_echo_frames(a_log1, 0x101u) >= a_before_add + 8 &&
                               count_echo_frames(a_log1, 0x201u) >= 3 && count_direct_frames(a_log1, 0x201u) >= 3;
                    },
                    "1bus: A & B bidirectional CAN0 frames after adding B");
                require(int_value_of(*h, "B", "u") == 15 && int_value_of(*h, "B", "u_writes") == 0,
                        "1bus: B #1 must start with default u=15, u_writes=0");

                // Verify bridge PID and A identity/PID/generation unchanged.
                verify_bridges_unchanged(dctx.sink, bridge_pids, "1bus after StartPeer(B)");
                {
                    const control::PeerInfo a_now = connected_peer_of(*h, "A");
                    require(a_now.connection_id == a1.connection_id && a_now.incarnation == a1.incarnation &&
                                peer_generation_of(*h, "A", a_now.connection_id, a_now.incarnation) == a1_gen &&
                                process_alive(a1_pid),
                            "1bus: A identity/PID/generation must stay unchanged after adding B");
                }

                // Mutate B.u = 44 via WriteBound before stopping B.
                {
                    const WriteBoundCallResult w = call_write_bound_int(*stub, "B", "u", 44, b1_conn, b1_inc);
                    require(w.status.ok(), "1bus: WriteBound(B.u=44) RPC failed");
                    eventually([&] { return try_int_value(*h, "B", "u") == std::optional<std::int64_t>(44); },
                               "1bus: B.u mutated to 44");
                }

                // Stop B; verify OS reap while A continues.
                const std::size_t a_before_stop_b = count_echo_frames(a_log1, 0x101u);
                {
                    const StopPeerCallResult stp = call_stop_peer(*stub, "B", b1_conn, b1_inc);
                    require(stp.status.ok() && !stp.reply.forced(),
                            "1bus: StopPeer(B) #1 failed: " + stp.status.error_message());
                    eventually([&] { return !process_alive(b1_pid); }, "1bus: OS reap of B #1");
                    std::error_code ec;
                    fs::remove(sub / "B.pid", ec);
                }
                eventually([&] { return count_echo_frames(a_log1, 0x101u) >= a_before_stop_b + 8; },
                           "1bus: A continues echoing CAN0 after StopPeer(B)");

                // Invalid out-of-range initial_inputs must fail with INVALID_ARGUMENT and 0 spawns.
                {
                    const std::size_t spawns_before = tracker.count("B", "spawn");
                    const StartPeerCallResult bad =
                        call_start_peer(*stub, "B", {control::Write{"cap", std::int64_t{150}}});
                    require(bad.status.error_code() == grpc::StatusCode::INVALID_ARGUMENT,
                            "1bus: out-of-range initial input expected INVALID_ARGUMENT, got code=" +
                                std::to_string(static_cast<int>(bad.status.error_code())));
                    require(tracker.count("B", "spawn") == spawns_before,
                            "1bus: invalid initial_inputs must spawn 0 processes");
                }

                // Restart B with empty initial_inputs (reset mode -> u resets to 15, NOT 44).
                const StartPeerCallResult b_start2 = call_start_peer(*stub, "B");
                require(b_start2.status.ok(), "1bus: restart StartPeer(B) #2 failed: " + b_start2.status.error_message());
                const std::uint64_t b2_conn = b_start2.reply.connection_id();
                const std::string b2_inc = b_start2.reply.incarnation();
                const long b2_pid = read_pid_file(sub / "B.pid");
                require(b2_conn > b1_conn && b2_inc != b1_inc && b2_pid != b1_pid,
                        "1bus: B #2 must have new connection_id, incarnation, and PID");
                eventually([&] { return try_int_value(*h, "B", "step_count").value_or(0) >= 3; },
                           "1bus: B #2 stepping");
                require(int_value_of(*h, "B", "u") == 15 && int_value_of(*h, "B", "u_writes") == 0,
                        "1bus: B #2 reset mode must restore default u=15 with u_writes=0");

                // Stale WriteBound AND stale StopPeer targeting old B #1 must both be rejected.
                {
                    const WriteBoundCallResult stale_w = call_write_bound_int(*stub, "B", "u", 99, b1_conn, b1_inc);
                    require(stale_w.status.ok() && stale_w.reply.has_operation() &&
                                stale_w.reply.operation().targets_size() == 1 &&
                                stale_w.reply.operation().targets(0).status() == TargetStatus::TARGET_STATUS_INVALID &&
                                stale_w.reply.operation().targets(0).applied_writes() == 0,
                            "1bus: stale WriteBound to old B must settle TARGET_STATUS_INVALID with 0 applied writes");
                    const StopPeerCallResult stale_s = call_stop_peer(*stub, "B", b1_conn, b1_inc);
                    require(stale_s.status.error_code() == grpc::StatusCode::FAILED_PRECONDITION &&
                                stale_s.reason == "connection-mismatch",
                            "1bus: stale StopPeer to old B must fail with connection-mismatch, got " + stale_s.reason);
                    require(process_alive(b2_pid) && int_value_of(*h, "B", "u") == 15,
                            "1bus: stale requests must leave B #2 alive and unmodified");
                }

                // Stop B #2 and restart B #3 with explicit override initial_inputs (u = 77 one-shot)
                // and hear-wall-log enabled so B can observe CAN0 continuity while we swap A.
                {
                    const StopPeerCallResult stp2 = call_stop_peer(*stub, "B", b2_conn, b2_inc);
                    require(stp2.status.ok() && !stp2.reply.forced(), "1bus: StopPeer(B) #2 failed");
                    eventually([&] { return !process_alive(b2_pid); }, "1bus: OS reap of B #2");
                    std::error_code ec;
                    fs::remove(sub / "B.pid", ec);
                }

                write_file_atomic(sub / "B.behaviour",
                                  "pid\nstep-variables\nrange-variables\nu-init 15\nu-setter-marker " +
                                      process::shown_path(b_u_marker) + "\ntalk-id CAN0 0x201 std 8\n" +
                                      "hear-wall-log CAN0 " + process::shown_path(b_log_persist) + "\n");
                const StartPeerCallResult b_start3 =
                    call_start_peer(*stub, "B", {control::Write{"u", std::int64_t{77}}});
                require(b_start3.status.ok(), "1bus: restart StartPeer(B) #3 failed: " + b_start3.status.error_message());
                const std::uint64_t b3_conn = b_start3.reply.connection_id();
                const std::string b3_inc = b_start3.reply.incarnation();
                const long b3_pid = read_pid_file(sub / "B.pid");
                require(b3_conn > b2_conn && b3_inc != b2_inc && b3_pid != b2_pid,
                        "1bus: B #3 must have new identity/PID");
                eventually(
                    [&] {
                        return try_int_value(*h, "B", "step_count").value_or(0) >= 5 &&
                               count_echo_frames(b_log_persist, 0x201u) >= 5;
                    },
                    "1bus: B #3 stepping and echoing CAN0");
                require(int_value_of(*h, "B", "u") == 77 && int_value_of(*h, "B", "u_writes") == 1 &&
                            read_file_text(b_u_marker) == "1\n",
                        "1bus: B #3 explicit override u=77 must apply exactly once");

                // Swap first ECU A: StopPeer(A) while B #3 continues -> StartPeer(A) -> both active.
                const std::size_t b_before_swap_a = count_echo_frames(b_log_persist, 0x201u);
                {
                    const StopPeerCallResult stop_a = call_stop_peer(*stub, "A", a1.connection_id, a1.incarnation);
                    require(stop_a.status.ok() && !stop_a.reply.forced(),
                            "1bus: StopPeer(A) failed: " + stop_a.status.error_message());
                    eventually([&] { return !process_alive(a1_pid); }, "1bus: OS reap of A #1");
                    std::error_code ec;
                    fs::remove(sub / "A.pid", ec);
                }
                eventually([&] { return count_echo_frames(b_log_persist, 0x201u) >= b_before_swap_a + 8; },
                           "1bus: B #3 continues echoing CAN0 while A is stopped");
                {
                    const control::PeerInfo b_now = connected_peer_of(*h, "B");
                    require(b_now.connection_id == b3_conn && b_now.incarnation == b3_inc && process_alive(b3_pid),
                            "1bus: B #3 must stay intact while A is swapped");
                }

                write_file_atomic(sub / "A.behaviour",
                                  "pid\nstep-variables\nrange-variables\ntalk-id CAN0 0x101 std 8\n"
                                  "hear-wall-log CAN0 " +
                                      process::shown_path(a_log2) + "\n");
                const StartPeerCallResult a_start2 = call_start_peer(*stub, "A");
                require(a_start2.status.ok(), "1bus: StartPeer(A) #2 failed: " + a_start2.status.error_message());
                const long a2_pid = read_pid_file(sub / "A.pid");
                require(a_start2.reply.connection_id() > a1.connection_id &&
                            a_start2.reply.incarnation() != a1.incarnation && a2_pid != a1_pid,
                        "1bus: restarted A #2 must have new connection_id, incarnation, and PID");
                eventually([&] { return count_echo_frames(a_log2, 0x101u) >= 8; },
                           "1bus: restarted A #2 echoing CAN0");
                verify_bridges_unchanged(dctx.sink, bridge_pids, "1bus end");
            });

        verify_outside_roundtrip(report, {"CAN0"}, "1bus-control");
        verify_echo_stream(parse_wall_hear_log(a_log1), 0x101u, {0x101u, 0x201u}, 20, "1bus A1 CAN0");
        verify_echo_stream(parse_wall_hear_log(a_log2), 0x101u, {0x101u, 0x201u}, 8, "1bus A2 CAN0");
        verify_echo_stream(parse_wall_hear_log(b_log_persist), 0x201u, {0x101u, 0x201u}, 15, "1bus B3 CAN0");
    }

    // ------------------------------------------------------------------------
    // 1B. 2-bus external CAN (subset-bus + independent-bus same CAN ID 0x301):
    //     CAN0=virtual:1, CAN1=virtual:2.
    //     A talks 0x301 on CAN0 and listens on CAN0 & CAN1 (does NOT talk on CAN1).
    //     Standby B (subset-bus: CAN1 only) talks 0x301 on CAN1.
    //     Standby C (both buses) talks 0x201 on CAN0 and 0x202 on CAN1.
    // ------------------------------------------------------------------------
    {
        const ScopedEnv env_scope("VEHICLE_SIL_FAKE_DEVICE_SCOPE", unique_device_scope("2bus"));
        const TempDir sub_dir(paths.scratch, "ext_2bus_same_id");
        const fs::path& sub = sub_dir.path;

        const fs::path a_can0_log = sub / "A_can0.csv";
        const fs::path a_can1_log = sub / "A_can1.csv";
        const fs::path b_can1_log = sub / "B_can1.csv";

        write_file_atomic(sub / "A.behaviour",
                          "pid\nstep-variables\ntalk-id CAN0 0x301 std 8\n"
                          "hear-wall-log CAN0 " +
                              process::shown_path(a_can0_log) + "\nhear-wall-log CAN1 " +
                              process::shown_path(a_can1_log) + "\n");
        write_file_atomic(sub / "B.behaviour",
                          "pid\nstep-variables\ntalk-id CAN1 0x301 std 8\n"
                          "hear-wall-log CAN1 " +
                              process::shown_path(b_can1_log) + "\n");
        write_file_atomic(sub / "C.behaviour",
                          "pid\nstep-variables\ntalk-id CAN0 0x201 std 8\ntalk-id CAN1 0x202 std 8\n");
        write_ext_sim_yaml(sub, {"CAN0", "CAN1"},
                           {{.name = "A", .executable = paths.test_ecu, .enabled = true},
                            {.name = "B", .executable = paths.test_ecu, .enabled = false},
                            {.name = "C", .executable = paths.test_ecu, .enabled = false}});

        const launch::RunRequest asked = make_ext_run_request(
            sub, paths.connect_tools, {{"CAN0", "virtual:1"}, {"CAN1", "virtual:2"}}, /*strict=*/true);

        const launch::RunReport report = run_ext_with_driver(
            asked, "2bus-same-id",
            [&](ExtRunDriverContext& dctx) {
                const std::shared_ptr<control::Hub> h = dctx.hub_latch.wait();
                auto channel = grpc::CreateChannel(dctx.sink.wait_control_addr(), grpc::InsecureChannelCredentials());
                auto stub = ControlService::NewStub(channel);

                const std::map<std::string, long> bridge_pids{
                    {"bridge.CAN0", dctx.sink.sole_started_pid("bridge.CAN0")},
                    {"bridge.CAN1", dctx.sink.sole_started_pid("bridge.CAN1")},
                };

                eventually([&] { return count_echo_frames(a_can0_log, 0x301u) >= 8; },
                           "2bus: A initial 0x301 echoes on CAN0");
                const control::PeerInfo a1 = connected_peer_of(*h, "A");
                const long a1_pid = read_pid_file(sub / "A.pid");
                // Before B joins CAN1, CAN0's 0x301 must NEVER leak onto CAN1.
                require(parse_wall_hear_log(a_can1_log).empty(),
                        "2bus: CAN0 0x301 leaked onto independent bus CAN1 before B started");

                // Add subset-bus B (CAN1 only) using the SAME CAN ID 0x301.
                const StartPeerCallResult b_start = call_start_peer(*stub, "B");
                require(b_start.status.ok(), "2bus: StartPeer(B) failed: " + b_start.status.error_message());
                const long b_pid = read_pid_file(sub / "B.pid");
                eventually(
                    [&] {
                        return count_echo_frames(a_can1_log, 0x301u) >= 6 &&
                               count_direct_frames(a_can1_log, 0x301u) >= 6 &&
                               count_echo_frames(b_can1_log, 0x301u) >= 6;
                    },
                    "2bus: B 0x301 frames & echoes on CAN1");
                // Verify CAN0 received ZERO direct 0x301 frames (only A's own inverted echoes).
                require(count_direct_frames(a_can0_log, 0x301u) == 0,
                        "2bus: CAN1 0x301 leaked onto independent bus CAN0");

                // Add multi-bus C (CAN0 0x201 + CAN1 0x202) mid-run.
                const StartPeerCallResult c_start = call_start_peer(*stub, "C");
                require(c_start.status.ok(), "2bus: StartPeer(C) failed: " + c_start.status.error_message());
                const long c_pid = read_pid_file(sub / "C.pid");
                eventually(
                    [&] {
                        return count_echo_frames(a_can0_log, 0x201u) >= 5 && count_echo_frames(a_can1_log, 0x202u) >= 5;
                    },
                    "2bus: C traffic observed on both CAN0 and CAN1");

                // Stop C and B cleanly; bridges stay alive & unchanged.
                require(call_stop_peer(*stub, "C", c_start.reply.connection_id(), c_start.reply.incarnation()).status.ok(),
                        "2bus: StopPeer(C) failed");
                eventually([&] { return !process_alive(c_pid); }, "2bus: OS reap of C");
                require(call_stop_peer(*stub, "B", b_start.reply.connection_id(), b_start.reply.incarnation()).status.ok(),
                        "2bus: StopPeer(B) failed");
                eventually([&] { return !process_alive(b_pid); }, "2bus: OS reap of B");
                {
                    const control::PeerInfo a_now = connected_peer_of(*h, "A");
                    require(a_now.connection_id == a1.connection_id && a_now.incarnation == a1.incarnation &&
                                process_alive(a1_pid),
                            "2bus: A identity/PID must remain unchanged across B/C lifecycle");
                }
                verify_bridges_unchanged(dctx.sink, bridge_pids, "2bus end");
            });

        verify_outside_roundtrip(report, {"CAN0", "CAN1"}, "2bus-same-id");
        verify_echo_stream(parse_wall_hear_log(a_can0_log), 0x301u, {0x301u, 0x201u}, 15, "2bus A CAN0");
        verify_echo_stream(parse_wall_hear_log(a_can1_log), 0x301u, {0x301u, 0x202u}, 6, "2bus A CAN1");
        verify_echo_stream(parse_wall_hear_log(b_can1_log), 0x301u, {0x301u, 0x202u}, 6, "2bus B CAN1");
    }
}

// ============================================================================================
// Part 2: 3-bus external CAN + virtual CAN mixed (split-bus + swap A)
//         + heavy first-step late-join ECU contrast (pre-connect vs first-step compute delay)
// ============================================================================================
void three_bus_mixed_virtual_and_heavy_first_step_contrast(const TestPaths& paths)
{
    const ScopedEnv env_channels("VEHICLE_SIL_FAKE_XL_CHANNELS", kFourDistinctVirtualChannels);
    const ScopedEnv env_echo("VEHICLE_SIL_FAKE_XL_ECHO", "0,1,2,3");

    // ------------------------------------------------------------------------
    // 2A. 3 external CAN buses (CAN0, CAN1, CAN2) + 1 virtual-only bus (VIRT_CAN):
    //     A on all 4; standby B on split (CAN1 + VIRT_CAN); standby C on split (CAN0 + CAN2).
    //     Add B -> add C -> stop & restart B -> stop C -> swap A while B runs.
    // ------------------------------------------------------------------------
    {
        const ScopedEnv env_scope("VEHICLE_SIL_FAKE_DEVICE_SCOPE", unique_device_scope("3bus"));
        const TempDir sub_dir(paths.scratch, "ext_3bus_mixed");
        const fs::path& sub = sub_dir.path;

        const fs::path a_c0 = sub / "A_c0.csv";
        const fs::path a_c1 = sub / "A_c1.csv";
        const fs::path a_c2 = sub / "A_c2.csv";
        const fs::path a_v = sub / "A_virt.csv";
        const fs::path b_c1 = sub / "B_c1.csv";
        const fs::path b_v = sub / "B_virt.csv";
        const fs::path b2_c1 = sub / "B2_c1.csv";
        const fs::path b2_v = sub / "B2_virt.csv";
        const fs::path a2_c0 = sub / "A2_c0.csv";
        const fs::path a2_c1 = sub / "A2_c1.csv";
        const fs::path a2_c2 = sub / "A2_c2.csv";

        const std::string a_beh =
            "pid\nstep-variables\n"
            "talk-id CAN0 0x101 std 8\ntalk-id CAN1 0x102 std 8\n"
            "talk-id CAN2 0x103 std 8\ntalk-id VIRT_CAN 0x104 std 8\n"
            "hear-wall-log CAN0 " + process::shown_path(a_c0) + "\n"
            "hear-wall-log CAN1 " + process::shown_path(a_c1) + "\n"
            "hear-wall-log CAN2 " + process::shown_path(a_c2) + "\n"
            "hear-wall-log VIRT_CAN " + process::shown_path(a_v) + "\n";

        write_file_atomic(sub / "A.behaviour", a_beh);
        write_file_atomic(sub / "B.behaviour",
                          "pid\nstep-variables\ntalk-id CAN1 0x202 std 8\ntalk-id VIRT_CAN 0x204 std 8\n"
                          "hear-wall-log CAN1 " + process::shown_path(b_c1) + "\n"
                          "hear-wall-log VIRT_CAN " + process::shown_path(b_v) + "\n");
        write_file_atomic(sub / "C.behaviour",
                          "pid\nstep-variables\ntalk-id CAN0 0x301 std 8\ntalk-id CAN2 0x303 std 8\n");

        write_ext_sim_yaml(sub, {"CAN0", "CAN1", "CAN2", "VIRT_CAN"},
                           {{.name = "A", .executable = paths.test_ecu, .enabled = true},
                            {.name = "B", .executable = paths.test_ecu, .enabled = false},
                            {.name = "C", .executable = paths.test_ecu, .enabled = false}});

        // VIRT_CAN is virtual-only with 1 initial participant (B starts disabled), which emits
        // single-participant warning at check time; run with strict=false and verify 0 errors
        // and 0 connect-* warnings.
        const launch::RunRequest asked = make_ext_run_request(
            sub, paths.connect_tools, {{"CAN0", "virtual:1"}, {"CAN1", "virtual:2"}, {"CAN2", "virtual:3"}},
            /*strict=*/false);

        const launch::RunReport report = run_ext_with_driver(
            asked, "3bus-mixed",
            [&](ExtRunDriverContext& dctx) {
                const std::shared_ptr<control::Hub> h = dctx.hub_latch.wait();
                auto channel = grpc::CreateChannel(dctx.sink.wait_control_addr(), grpc::InsecureChannelCredentials());
                auto stub = ControlService::NewStub(channel);

                const std::map<std::string, long> bridge_pids{
                    {"bridge.CAN0", dctx.sink.sole_started_pid("bridge.CAN0")},
                    {"bridge.CAN1", dctx.sink.sole_started_pid("bridge.CAN1")},
                    {"bridge.CAN2", dctx.sink.sole_started_pid("bridge.CAN2")},
                };
                require(dctx.sink.started_pids("bridge.VIRT_CAN").empty(),
                        "3bus: VIRT_CAN must not spawn a bridge");

                eventually(
                    [&] {
                        return count_echo_frames(a_c0, 0x101u) >= 6 && count_echo_frames(a_c1, 0x102u) >= 6 &&
                               count_echo_frames(a_c2, 0x103u) >= 6;
                    },
                    "3bus: A initial echoes on CAN0/CAN1/CAN2");
                const control::PeerInfo a1 = connected_peer_of(*h, "A");
                const long a1_pid = read_pid_file(sub / "A.pid");

                // Add split-bus B (CAN1 + VIRT_CAN) and C (CAN0 + CAN2).
                const StartPeerCallResult b1 = call_start_peer(*stub, "B");
                require(b1.status.ok(), "3bus: StartPeer(B) #1 failed: " + b1.status.error_message());
                const long b1_pid = read_pid_file(sub / "B.pid");

                const StartPeerCallResult c1 = call_start_peer(*stub, "C");
                require(c1.status.ok(), "3bus: StartPeer(C) failed: " + c1.status.error_message());
                const long c1_pid = read_pid_file(sub / "C.pid");

                eventually(
                    [&] {
                        return count_echo_frames(a_c0, 0x301u) >= 4 && count_echo_frames(a_c1, 0x202u) >= 4 &&
                               count_echo_frames(a_c2, 0x303u) >= 4 && count_direct_frames(a_v, 0x204u) >= 4 &&
                               count_direct_frames(b_v, 0x104u) >= 4;
                    },
                    "3bus: all 3 external buses and virtual bus active across A, B, C");

                // Stop & restart B; stop C.
                require(call_stop_peer(*stub, "B", b1.reply.connection_id(), b1.reply.incarnation()).status.ok(),
                        "3bus: StopPeer(B) #1 failed");
                eventually([&] { return !process_alive(b1_pid); }, "3bus: OS reap of B #1");
                std::error_code ec;
                fs::remove(sub / "B.pid", ec);

                write_file_atomic(sub / "B.behaviour",
                                  "pid\nstep-variables\ntalk-id CAN1 0x202 std 8\ntalk-id VIRT_CAN 0x205 std 8\n"
                                  "hear-wall-log CAN1 " + process::shown_path(b2_c1) + "\n"
                                  "hear-wall-log VIRT_CAN " + process::shown_path(b2_v) + "\n");
                const StartPeerCallResult b2 = call_start_peer(*stub, "B");
                require(b2.status.ok() && b2.reply.connection_id() > b1.reply.connection_id() &&
                            b2.reply.incarnation() != b1.reply.incarnation(),
                        "3bus: restart StartPeer(B) #2 failed or reused identity");
                const long b2_pid = read_pid_file(sub / "B.pid");
                eventually(
                    [&] { return count_echo_frames(b2_c1, 0x202u) >= 5 && count_direct_frames(a_v, 0x205u) >= 4; },
                    "3bus: B #2 echoing on CAN1 and talking on VIRT_CAN");

                require(call_stop_peer(*stub, "C", c1.reply.connection_id(), c1.reply.incarnation()).status.ok(),
                        "3bus: StopPeer(C) failed");
                eventually([&] { return !process_alive(c1_pid); }, "3bus: OS reap of C");

                // Swap A while B #2 keeps running on CAN1.
                const std::size_t b2_before_swap = count_echo_frames(b2_c1, 0x202u);
                require(call_stop_peer(*stub, "A", a1.connection_id, a1.incarnation).status.ok(),
                        "3bus: StopPeer(A) failed");
                eventually([&] { return !process_alive(a1_pid); }, "3bus: OS reap of A #1");
                fs::remove(sub / "A.pid", ec);
                eventually([&] { return count_echo_frames(b2_c1, 0x202u) >= b2_before_swap + 6; },
                           "3bus: B #2 continues on CAN1 while A is stopped");
                require(process_alive(b2_pid), "3bus: B #2 alive during A swap");

                write_file_atomic(sub / "A.behaviour",
                                  "pid\nstep-variables\n"
                                  "talk-id CAN0 0x101 std 8\ntalk-id CAN1 0x102 std 8\ntalk-id CAN2 0x103 std 8\n"
                                  "hear-wall-log CAN0 " + process::shown_path(a2_c0) + "\n"
                                  "hear-wall-log CAN1 " + process::shown_path(a2_c1) + "\n"
                                  "hear-wall-log CAN2 " + process::shown_path(a2_c2) + "\n");
                const StartPeerCallResult a2 = call_start_peer(*stub, "A");
                require(a2.status.ok() && a2.reply.connection_id() > a1.connection_id,
                        "3bus: StartPeer(A) #2 failed");
                eventually(
                    [&] {
                        return count_echo_frames(a2_c0, 0x101u) >= 5 && count_echo_frames(a2_c1, 0x102u) >= 5 &&
                               count_echo_frames(a2_c2, 0x103u) >= 5;
                    },
                    "3bus: restarted A #2 echoing on CAN0/CAN1/CAN2");
                verify_bridges_unchanged(dctx.sink, bridge_pids, "3bus end");
            });

        verify_outside_roundtrip(report, {"CAN0", "CAN1", "CAN2"}, "3bus-mixed");
        require(report.errors() == 0, "3bus-mixed: expected 0 errors, got " + format_findings(report.findings));
        for (const auto& f : report.findings)
        {
            require(f.severity != config::Severity::Warning || f.code.rfind("connect-", 0) != 0,
                    "3bus-mixed: unexpected connect warning: " + f.code + " " + f.message);
        }
        verify_echo_stream(parse_wall_hear_log(a_c0), 0x101u, {0x101u, 0x301u}, 12, "3bus A1 CAN0");
        verify_echo_stream(parse_wall_hear_log(a_c1), 0x102u, {0x102u, 0x202u}, 12, "3bus A1 CAN1");
        verify_echo_stream(parse_wall_hear_log(a_c2), 0x103u, {0x103u, 0x303u}, 12, "3bus A1 CAN2");
        verify_direct_stream(parse_wall_hear_log(a_v), 0x204u, {0x204u, 0x205u}, 4, "3bus A1 VIRT_CAN B1");
        verify_direct_stream(parse_wall_hear_log(a_v), 0x205u, {0x204u, 0x205u}, 4, "3bus A1 VIRT_CAN B2");
        verify_direct_stream(parse_wall_hear_log(b_v), 0x104u, {0x104u}, 4, "3bus B1 VIRT_CAN");
        verify_echo_stream(parse_wall_hear_log(b2_c1), 0x202u, {0x102u, 0x202u}, 10, "3bus B2 CAN1");
        verify_echo_stream(parse_wall_hear_log(a2_c0), 0x101u, {0x101u}, 5, "3bus A2 CAN0");
        verify_echo_stream(parse_wall_hear_log(a2_c1), 0x102u, {0x102u, 0x202u}, 5, "3bus A2 CAN1");
        verify_echo_stream(parse_wall_hear_log(a2_c2), 0x103u, {0x103u}, 5, "3bus A2 CAN2");
    }

    // ------------------------------------------------------------------------
    // 2B. Heavy first-step late-join ECU contrast (pre-connect delay vs heavy
    //     first-step compute delay) on 2-bus external CAN:
    //     - PreDelay blocks BEFORE connecting to SIL Kit while A keeps exchanging
    //       continuous echoed frames on CAN0 & CAN1; then joins cleanly.
    //     - HeavyFirstStep sleeps 250ms inside its first step; joins & steps cleanly.
    //     - Print observational inter-frame gap metrics on A's buses (never assert
    //       a wall-clock max-ms threshold).
    // ------------------------------------------------------------------------
    {
        const ScopedEnv env_scope("VEHICLE_SIL_FAKE_DEVICE_SCOPE", unique_device_scope("heavy-contrast"));
        const TempDir sub_dir(paths.scratch, "ext_heavy_contrast");
        const fs::path& sub = sub_dir.path;
        InvocationTracker tracker(sub / "invocations");
        tracker.enable_in(sub);

        const fs::path pre_go = sub / "pre_connect.go";
        const fs::path a_c0 = sub / "A_c0.csv";
        const fs::path a_c1 = sub / "A_c1.csv";

        write_file_atomic(sub / "A.behaviour",
                          "pid\nstep-variables\ntalk-id CAN0 0x101 std 8\ntalk-id CAN1 0x102 std 8\n"
                          "hear-wall-log CAN0 " + process::shown_path(a_c0) + "\n"
                          "hear-wall-log CAN1 " + process::shown_path(a_c1) + "\n");
        write_file_atomic(sub / "PreDelay.behaviour",
                          "pid\nstep-variables\ntalk-id CAN1 0x202 std 8\nwait-file-before-connect " +
                              process::shown_path(pre_go) + "\n");
        write_file_atomic(sub / "HeavyFirstStep.behaviour",
                          "pid\nstep-variables\ntalk-id CAN1 0x203 std 8\nslow-first-step-ms 250\n");

        write_ext_sim_yaml(sub, {"CAN0", "CAN1"},
                           {{.name = "A", .executable = paths.test_ecu, .enabled = true},
                            {.name = "PreDelay", .executable = paths.test_ecu, .enabled = false},
                            {.name = "HeavyFirstStep", .executable = paths.test_ecu, .enabled = false}});

        const launch::RunRequest asked = make_ext_run_request(
            sub, paths.connect_tools, {{"CAN0", "virtual:1"}, {"CAN1", "virtual:2"}}, /*strict=*/true);

        std::int64_t pre_t0 = 0, pre_t1 = 0, heavy_t0 = 0, heavy_t1 = 0;
        const auto now_steady_ns = [] {
            return std::chrono::duration_cast<std::chrono::nanoseconds>(
                       std::chrono::steady_clock::now().time_since_epoch())
                .count();
        };
        const auto release_pre = [pre_go] { write_file_atomic(pre_go, "cleanup\n"); };

        const launch::RunReport report = run_ext_with_driver(
            asked, "heavy-contrast",
            [&](ExtRunDriverContext& dctx) {
                const std::shared_ptr<control::Hub> h = dctx.hub_latch.wait();
                auto channel = grpc::CreateChannel(dctx.sink.wait_control_addr(), grpc::InsecureChannelCredentials());
                auto stub = ControlService::NewStub(channel);

                eventually([&] { return count_echo_frames(a_c0, 0x101u) >= 8 && count_echo_frames(a_c1, 0x102u) >= 8; },
                           "heavy-contrast: A baseline echoes");

                // Window 1: Pre-connect delay (A keeps running continuously while PreDelay waits before connect).
                pre_t0 = now_steady_ns();
                {
                    AsyncStartPeerTask pre_task(*stub, "PreDelay", {}, {}, release_pre);
                    eventually([&] { return tracker.count("PreDelay", "spawn") == 1; },
                               "heavy-contrast: PreDelay spawned and waiting before connect");
                    const std::size_t c0_mark = count_echo_frames(a_c0, 0x101u);
                    const std::size_t c1_mark = count_echo_frames(a_c1, 0x102u);
                    eventually(
                        [&] {
                            return count_echo_frames(a_c0, 0x101u) >= c0_mark + 15 &&
                                   count_echo_frames(a_c1, 0x102u) >= c1_mark + 15;
                        },
                        "heavy-contrast: A continues uninterrupted during PreDelay pre-connect wait");
                    write_file_atomic(pre_go, "go\n");
                    require(pre_task.future.wait_for(scaled_timeout(30s)) == std::future_status::ready,
                            "heavy-contrast: PreDelay StartPeer did not complete after release");
                    const StartPeerCallResult pre_res = pre_task.future.get();
                    pre_task.join();
                    require(pre_res.status.ok(),
                            "heavy-contrast: PreDelay StartPeer failed: " + pre_res.status.error_message());
                    eventually([&] { return try_int_value(*h, "PreDelay", "step_count").value_or(0) >= 3; },
                               "heavy-contrast: PreDelay stepping");
                    pre_t1 = now_steady_ns();
                    const long pre_pid = read_pid_file(sub / "PreDelay.pid");
                    require(call_stop_peer(*stub, "PreDelay", pre_res.reply.connection_id(),
                                           pre_res.reply.incarnation())
                                .status.ok(),
                            "heavy-contrast: StopPeer(PreDelay) failed");
                    eventually([&] { return !process_alive(pre_pid); }, "heavy-contrast: OS reap of PreDelay");
                }

                // Window 2: Heavy first-step compute delay (250ms sleep inside HeavyFirstStep's first step).
                heavy_t0 = now_steady_ns();
                {
                    const StartPeerCallResult heavy_res = call_start_peer(*stub, "HeavyFirstStep");
                    require(heavy_res.status.ok(),
                            "heavy-contrast: HeavyFirstStep StartPeer failed: " + heavy_res.status.error_message());
                    const std::size_t c0_mark = count_echo_frames(a_c0, 0x101u);
                    const std::size_t c1_mark = count_echo_frames(a_c1, 0x102u);
                    eventually(
                        [&] {
                            return try_int_value(*h, "HeavyFirstStep", "step_count").value_or(0) >= 3 &&
                                   count_echo_frames(a_c0, 0x101u) >= c0_mark + 10 &&
                                   count_echo_frames(a_c1, 0x102u) >= c1_mark + 10;
                        },
                        "heavy-contrast: HeavyFirstStep completed slow first step and A continued");
                    heavy_t1 = now_steady_ns();
                    const long heavy_pid = read_pid_file(sub / "HeavyFirstStep.pid");
                    require(call_stop_peer(*stub, "HeavyFirstStep", heavy_res.reply.connection_id(),
                                           heavy_res.reply.incarnation())
                                .status.ok(),
                            "heavy-contrast: StopPeer(HeavyFirstStep) failed");
                    eventually([&] { return !process_alive(heavy_pid); }, "heavy-contrast: OS reap of HeavyFirstStep");
                }
            },
            /*expect_ok=*/true, /*stop_on_driver_exit=*/true, release_pre);

        const auto frames_c0 = parse_wall_hear_log(a_c0);
        const auto frames_c1 = parse_wall_hear_log(a_c1);
        verify_outside_roundtrip(report, {"CAN0", "CAN1"}, "heavy-contrast");
        verify_echo_stream(frames_c0, 0x101u, {0x101u}, 30, "heavy-contrast A CAN0");
        verify_echo_stream(frames_c1, 0x102u, {0x102u, 0x202u, 0x203u}, 30, "heavy-contrast A CAN1");

        // Strictly observational inter-frame gap telemetry (never a wall-clock max-ms assertion).
        log_observational_gap_metrics(frames_c0, 0x101u, pre_t0, pre_t1, "CAN0 pre_connect_delay");
        log_observational_gap_metrics(frames_c1, 0x102u, pre_t0, pre_t1, "CAN1 pre_connect_delay");
        log_observational_gap_metrics(frames_c0, 0x101u, heavy_t0, heavy_t1, "CAN0 heavy_first_step_250ms");
        log_observational_gap_metrics(frames_c1, 0x102u, heavy_t0, heavy_t1, "CAN1 heavy_first_step_250ms");
    }
}

// ============================================================================================
// Part 3: Real Diagnostic ECU (StartPeer/StopPeer/restart), pre-commit failure (local recovery,
//         zero auto-retry), post-commit failure (normal ECU + Diagnostic ECU), and 2nd-bus
//         bridge exit-0 disappearance (connect-lost)
// ============================================================================================
void diagnostic_ecu_and_failure_recovery_boundaries(const TestPaths& paths)
{
    const ScopedEnv env_channels("VEHICLE_SIL_FAKE_XL_CHANNELS", kFourDistinctVirtualChannels);
    const ScopedEnv env_echo("VEHICLE_SIL_FAKE_XL_ECHO", "0,1,2,3");

    // ------------------------------------------------------------------------
    // 3A. Diagnostic ECU mid-run StartPeer -> StopPeer -> restart on external CAN
    //     + pre-commit startup failure (local recovery only, 0 auto-retry, A continues).
    // ------------------------------------------------------------------------
    {
        const ScopedEnv env_scope("VEHICLE_SIL_FAKE_DEVICE_SCOPE", unique_device_scope("diag-prefail"));
        const TempDir sub_dir(paths.scratch, "ext_diag_and_prefail");
        const fs::path& sub = sub_dir.path;
        InvocationTracker tracker(sub / "invocations");
        tracker.enable_in(sub);

        const fs::path a_c0 = sub / "A_c0.csv";
        const fs::path a_c1 = sub / "A_c1.csv";

        write_file_atomic(sub / "A.behaviour",
                          "pid\nstep-variables\ntalk-id CAN0 0x101 std 8\n"
                          "hear-wall-log CAN0 " + process::shown_path(a_c0) + "\n"
                          "hear-wall-log CAN1 " + process::shown_path(a_c1) + "\n");
        write_file_atomic(sub / "PreFail.behaviour",
                          "pid\nstep-variables\ntalk-id CAN1 0x202 std 8\nexit-before-start 7\n");

        write_ext_sim_yaml(
            sub, {"CAN0", "CAN1"},
            {{.name = "A", .executable = paths.test_ecu, .enabled = true},
             {.name = "Diagnostic",
              .executable = paths.diagnostic_ecu,
              .enabled = false,
              .network_names = {{"CAN1", "DIAG_CAN"}}},
             {.name = "PreFail", .executable = paths.test_ecu, .enabled = false}});

        const launch::RunRequest asked = make_ext_run_request(
            sub, paths.connect_tools, {{"CAN0", "virtual:1"}, {"CAN1", "virtual:2"}}, /*strict=*/true);

        const launch::RunReport report = run_ext_with_driver(
            asked, "diag-prefail",
            [&](ExtRunDriverContext& dctx) {
                const std::shared_ptr<control::Hub> h = dctx.hub_latch.wait();
                auto channel = grpc::CreateChannel(dctx.sink.wait_control_addr(), grpc::InsecureChannelCredentials());
                auto stub = ControlService::NewStub(channel);

                const std::map<std::string, long> bridge_pids{
                    {"bridge.CAN0", dctx.sink.sole_started_pid("bridge.CAN0")},
                    {"bridge.CAN1", dctx.sink.sole_started_pid("bridge.CAN1")},
                };
                eventually([&] { return count_echo_frames(a_c0, 0x101u) >= 6; }, "diag-prefail: A baseline echoes");
                const control::PeerInfo a1 = connected_peer_of(*h, "A");
                const long a1_pid = read_pid_file(sub / "A.pid");

                // 1. Mid-run StartPeer("Diagnostic") -> observes 0x701 request & 0x709 external echo -> StopPeer.
                const StartPeerCallResult d1 = call_start_peer(*stub, "Diagnostic");
                require(d1.status.ok(), "diag-prefail: StartPeer(Diagnostic) #1 failed: " + d1.status.error_message());
                const long d1_pid = dctx.sink.latest_started_pid("Diagnostic");
                require(process_alive(d1_pid), "diag-prefail: Diagnostic #1 PID must be alive");

                eventually(
                    [&] {
                        return try_int_value(*h, "Diagnostic", "diagnostic.requests_attempted").value_or(0) >= 1 &&
                               try_int_value(*h, "Diagnostic", "diagnostic.result").value_or(0) != 0 &&
                               log_has_id(a_c1, 0x701u) && log_has_id(a_c1, 0x709u);
                    },
                    "diag-prefail: Diagnostic #1 request 0x701 & external echo 0x709 on CAN1");
                const std::int64_t d1_res = int_value_of(*h, "Diagnostic", "diagnostic.result");
                require(int_value_of(*h, "Diagnostic", "diagnostic.send_failed") == 0,
                        "diag-prefail: Diagnostic #1 send_failed must be 0");
                std::fprintf(stderr, "[metrics] Diagnostic #1 result=%lld (1=succeeded,2=timed_out)\n",
                             static_cast<long long>(d1_res));

                {
                    const StopPeerCallResult stp =
                        call_stop_peer(*stub, "Diagnostic", d1.reply.connection_id(), d1.reply.incarnation());
                    require(stp.status.ok() && !stp.reply.forced(),
                            "diag-prefail: StopPeer(Diagnostic) #1 failed: " + stp.status.error_message());
                    eventually([&] { return !process_alive(d1_pid); }, "diag-prefail: OS reap of Diagnostic #1");
                }

                // 2. Restart Diagnostic mid-run -> new connection_id/incarnation/PID, stale StopPeer rejected.
                const StartPeerCallResult d2 = call_start_peer(*stub, "Diagnostic");
                require(d2.status.ok(), "diag-prefail: StartPeer(Diagnostic) #2 failed: " + d2.status.error_message());
                const long d2_pid = dctx.sink.latest_started_pid("Diagnostic");
                require(d2.reply.connection_id() > d1.reply.connection_id() &&
                            d2.reply.incarnation() != d1.reply.incarnation() && d2_pid != d1_pid,
                        "diag-prefail: restarted Diagnostic must have new connection_id, incarnation, and PID");
                {
                    const StopPeerCallResult stale =
                        call_stop_peer(*stub, "Diagnostic", d1.reply.connection_id(), d1.reply.incarnation());
                    require(stale.status.error_code() == grpc::StatusCode::FAILED_PRECONDITION &&
                                stale.reason == "connection-mismatch",
                            "diag-prefail: stale StopPeer(Diagnostic) expected connection-mismatch, got " +
                                stale.reason);
                }
                eventually(
                    [&] {
                        return try_int_value(*h, "Diagnostic", "diagnostic.requests_attempted").value_or(0) >= 1 &&
                               try_int_value(*h, "Diagnostic", "diagnostic.result").value_or(0) != 0;
                    },
                    "diag-prefail: Diagnostic #2 completed request");
                require(int_value_of(*h, "Diagnostic", "diagnostic.send_failed") == 0,
                        "diag-prefail: Diagnostic #2 send_failed must be 0");
                require(call_stop_peer(*stub, "Diagnostic", d2.reply.connection_id(), d2.reply.incarnation())
                            .status.ok(),
                        "diag-prefail: StopPeer(Diagnostic) #2 failed");
                eventually([&] { return !process_alive(d2_pid); }, "diag-prefail: OS reap of Diagnostic #2");

                // 3. Pre-commit startup failure: PreFail exits before joining -> local recovery only,
                //    0 auto-retry, A and bridges uninterrupted, subsequent fixed StartPeer succeeds.
                const std::size_t a_before_prefail = count_echo_frames(a_c0, 0x101u);
                {
                    const StartPeerCallResult fail = call_start_peer(*stub, "PreFail");
                    require(fail.status.error_code() == grpc::StatusCode::FAILED_PRECONDITION &&
                                fail.reason == "peer-start-failed",
                            "diag-prefail: pre-commit exit expected FAILED_PRECONDITION/peer-start-failed, got code=" +
                                std::to_string(static_cast<int>(fail.status.error_code())) + " reason=" + fail.reason);
                    require(tracker.count("PreFail", "spawn") == 1,
                            "diag-prefail: pre-commit failure must never auto-retry (expected 1 spawn, got " +
                                std::to_string(tracker.count("PreFail", "spawn")) + ")");
                }
                eventually([&] { return count_echo_frames(a_c0, 0x101u) >= a_before_prefail + 8; },
                           "diag-prefail: A continues uninterrupted after pre-commit failure");
                verify_bridges_unchanged(dctx.sink, bridge_pids, "diag-prefail after pre-commit failure");
                {
                    const control::PeerInfo a_now = connected_peer_of(*h, "A");
                    require(a_now.connection_id == a1.connection_id && a_now.incarnation == a1.incarnation &&
                                process_alive(a1_pid),
                            "diag-prefail: A must remain intact after pre-commit failure");
                }

                // Fix PreFail behaviour and verify local recovery allows subsequent StartPeer to succeed.
                write_file_atomic(sub / "PreFail.behaviour", "pid\nstep-variables\ntalk-id CAN1 0x202 std 8\n");
                const StartPeerCallResult recovered = call_start_peer(*stub, "PreFail");
                require(recovered.status.ok(),
                        "diag-prefail: StartPeer(PreFail) recovery failed: " + recovered.status.error_message());
                const long pf_pid = read_pid_file(sub / "PreFail.pid");
                eventually([&] { return try_int_value(*h, "PreFail", "step_count").value_or(0) >= 3; },
                           "diag-prefail: recovered PreFail stepping");
                require(call_stop_peer(*stub, "PreFail", recovered.reply.connection_id(), recovered.reply.incarnation())
                            .status.ok(),
                        "diag-prefail: StopPeer(PreFail) failed");
                eventually([&] { return !process_alive(pf_pid); }, "diag-prefail: OS reap of PreFail");
            });

        verify_outside_roundtrip(report, {"CAN0", "CAN1"}, "diag-prefail");
        verify_echo_stream(parse_wall_hear_log(a_c0), 0x101u, {0x101u}, 20, "diag-prefail A CAN0");
    }

    // ------------------------------------------------------------------------
    // 3B. Post-commit failure — normal ECU (exits after StartPeer commits ->
    //     Run aborts with failed_participant == "FailEcu").
    // ------------------------------------------------------------------------
    {
        const ScopedEnv env_scope("VEHICLE_SIL_FAKE_DEVICE_SCOPE", unique_device_scope("postfail-ecu"));
        const TempDir sub_dir(paths.scratch, "ext_postfail_normal");
        const fs::path& sub = sub_dir.path;
        const fs::path crash_trigger = sub / "fail_ecu.crash";

        write_file_atomic(sub / "A.behaviour", "pid\nstep-variables\ntalk-id CAN0 0x101 std 8\nhear CAN1\n");
        write_file_atomic(sub / "FailEcu.behaviour",
                          "pid\nstep-variables\ntalk-id CAN1 0x202 std 8\nexit-on-file " +
                              process::shown_path(crash_trigger) + " 9\n");

        write_ext_sim_yaml(sub, {"CAN0", "CAN1"},
                           {{.name = "A", .executable = paths.test_ecu, .enabled = true},
                            {.name = "FailEcu", .executable = paths.test_ecu, .enabled = false}});

        const launch::RunRequest asked = make_ext_run_request(
            sub, paths.connect_tools, {{"CAN0", "virtual:1"}, {"CAN1", "virtual:2"}}, /*strict=*/true);

        const launch::RunReport report = run_ext_with_driver(
            asked, "postfail-normal",
            [&](ExtRunDriverContext& dctx) {
                const std::shared_ptr<control::Hub> h = dctx.hub_latch.wait();
                auto channel = grpc::CreateChannel(dctx.sink.wait_control_addr(), grpc::InsecureChannelCredentials());
                auto stub = ControlService::NewStub(channel);

                eventually([&] { return try_int_value(*h, "A", "step_count").value_or(0) >= 3; },
                           "postfail-normal: A stepping");
                const StartPeerCallResult started = call_start_peer(*stub, "FailEcu");
                require(started.status.ok(),
                        "postfail-normal: StartPeer(FailEcu) failed: " + started.status.error_message());
                eventually([&] { return try_int_value(*h, "FailEcu", "step_count").value_or(0) >= 3; },
                           "postfail-normal: FailEcu stepping after commit");
                write_file_atomic(crash_trigger, "boom\n");
            },
            /*expect_ok=*/false, /*stop_on_driver_exit=*/false);

        require(report.result() == launch::RunResult::Failed && report.run.has_value() &&
                    report.run->end.simulation == runner::SimulationEnd::Aborted &&
                    report.run->end.failed_participant == "FailEcu",
                "postfail-normal: expected Failed/Aborted naming FailEcu, got result=" + report.message() +
                    " failed_participant=" + (report.run ? report.run->end.failed_participant : "<none>"));
    }

    // ------------------------------------------------------------------------
    // 3C. Post-commit failure — real Diagnostic ECU (killed after StartPeer
    //     commits -> Run aborts with failed_participant == "Diagnostic").
    // ------------------------------------------------------------------------
    {
        const ScopedEnv env_scope("VEHICLE_SIL_FAKE_DEVICE_SCOPE", unique_device_scope("postfail-diag"));
        const TempDir sub_dir(paths.scratch, "ext_postfail_diag");
        const fs::path& sub = sub_dir.path;

        write_file_atomic(sub / "A.behaviour", "pid\nstep-variables\ntalk-id CAN0 0x101 std 8\nhear CAN1\n");
        write_ext_sim_yaml(sub, {"CAN0", "CAN1"},
                           {{.name = "A", .executable = paths.test_ecu, .enabled = true},
                            {.name = "Diagnostic",
                             .executable = paths.diagnostic_ecu,
                             .enabled = false,
                             .network_names = {{"CAN1", "DIAG_CAN"}}}});

        const launch::RunRequest asked = make_ext_run_request(
            sub, paths.connect_tools, {{"CAN0", "virtual:1"}, {"CAN1", "virtual:2"}}, /*strict=*/true);

        const launch::RunReport report = run_ext_with_driver(
            asked, "postfail-diag",
            [&](ExtRunDriverContext& dctx) {
                const std::shared_ptr<control::Hub> h = dctx.hub_latch.wait();
                auto channel = grpc::CreateChannel(dctx.sink.wait_control_addr(), grpc::InsecureChannelCredentials());
                auto stub = ControlService::NewStub(channel);

                eventually([&] { return try_int_value(*h, "A", "step_count").value_or(0) >= 3; },
                           "postfail-diag: A stepping");
                const StartPeerCallResult started = call_start_peer(*stub, "Diagnostic");
                require(started.status.ok(),
                        "postfail-diag: StartPeer(Diagnostic) failed: " + started.status.error_message());
                const long diag_pid = dctx.sink.latest_started_pid("Diagnostic");
                eventually(
                    [&] {
                        return try_int_value(*h, "Diagnostic", "diagnostic.requests_attempted").value_or(0) >= 1;
                    },
                    "postfail-diag: Diagnostic active after commit");
                vehicle_sil::test::end_process(diag_pid, /*hard=*/true);
            },
            /*expect_ok=*/false, /*stop_on_driver_exit=*/false);

        require(report.result() == launch::RunResult::Failed && report.run.has_value() &&
                    report.run->end.simulation == runner::SimulationEnd::Aborted &&
                    report.run->end.failed_participant == "Diagnostic",
                "postfail-diag: expected Failed/Aborted naming Diagnostic, got result=" + report.message() +
                    " failed_participant=" + (report.run ? report.run->end.failed_participant : "<none>"));
    }

    // ------------------------------------------------------------------------
    // 3D. Bridge disappearance (2nd bus bridge exits with exit code 0 ->
    //     Run aborts with connect-lost identifying bridge.CAN1 / CAN1).
    // ------------------------------------------------------------------------
    {
        const ScopedEnv env_scope("VEHICLE_SIL_FAKE_DEVICE_SCOPE", unique_device_scope("bridge-lost"));
        const TempDir sub_dir(paths.scratch, "ext_bridge_lost_exit0");
        const fs::path& sub = sub_dir.path;

        write_file_atomic(sub / "A.behaviour", "pid\nstep-variables\ntalk-id CAN0 0x101 std 8\nhear CAN1\n");
        write_file_atomic(sub / "B.behaviour", "pid\nstep-variables\ntalk-id CAN1 0x202 std 8\n");
        write_ext_sim_yaml(sub, {"CAN0", "CAN1"},
                           {{.name = "A", .executable = paths.test_ecu, .enabled = true},
                            {.name = "B", .executable = paths.test_ecu, .enabled = false}});

        const launch::RunRequest asked = make_ext_run_request(
            sub, paths.connect_tools, {{"CAN0", "virtual:1"}, {"CAN1", "virtual:2"}}, /*strict=*/true);

        const launch::RunReport report = run_ext_with_driver(
            asked, "bridge-lost-exit0",
            [&](ExtRunDriverContext& dctx) {
                const std::shared_ptr<control::Hub> h = dctx.hub_latch.wait();
                auto channel = grpc::CreateChannel(dctx.sink.wait_control_addr(), grpc::InsecureChannelCredentials());
                auto stub = ControlService::NewStub(channel);

                const long bridge_can1_pid = dctx.sink.sole_started_pid("bridge.CAN1");
                eventually([&] { return try_int_value(*h, "A", "step_count").value_or(0) >= 3; },
                           "bridge-lost: A stepping");
                const StartPeerCallResult started = call_start_peer(*stub, "B");
                require(started.status.ok(), "bridge-lost: StartPeer(B) failed: " + started.status.error_message());
                eventually([&] { return try_int_value(*h, "B", "step_count").value_or(0) >= 3; },
                           "bridge-lost: B stepping on CAN1");

                // Ask 2nd-bus bridge to exit cleanly with exit code 0 (SIGTERM on POSIX, exit 0 on Windows).
                vehicle_sil::test::end_process(bridge_can1_pid, /*hard=*/false);
            },
            /*expect_ok=*/false, /*stop_on_driver_exit=*/false);

        require(report.result() == launch::RunResult::Failed && report.run.has_value() &&
                    report.run->end.simulation == runner::SimulationEnd::Aborted,
                "bridge-lost: expected Failed/Aborted, got " + report.message());
        const auto lost_it = std::find_if(report.findings.begin(), report.findings.end(), [](const config::Finding& f) {
            return f.code == "connect-lost" && f.message.find("bridge.CAN1") != std::string::npos &&
                   f.message.find("CAN1") != std::string::npos &&
                   f.message.find("exited with code 0") != std::string::npos;
        });
        require(lost_it != report.findings.end(),
                "bridge-lost: expected connect-lost finding identifying bridge.CAN1 exit 0, got findings: " +
                    format_findings(report.findings));
    }
}

// ============================================================================================
// Part 4: Final-ECU stop receipt closure (operator admin-required -> admin closes peer ops &
//         dynamic scenarios -> SimulationEnd::Ended + ended_without_virtual_ecus),
//         active dynamic scenario exclusion on time-locked external CAN,
//         and pure-SIL 0-ECU pause + rejoin regression
// ============================================================================================
void final_ecu_stop_closure_scenario_exclusion_and_pure_sil_regression(const TestPaths& paths)
{
    const ScopedEnv env_channels("VEHICLE_SIL_FAKE_XL_CHANNELS", kFourDistinctVirtualChannels);
    const ScopedEnv env_echo("VEHICLE_SIL_FAKE_XL_ECHO", "0,1,2,3");

    // ------------------------------------------------------------------------
    // 4A. Time-locked external-CAN final-ECU stop:
    //     operator StopPeer(A) -> PERMISSION_DENIED + admin-required (A continues);
    //     admin StopPeer(A) -> OK -> immediately closes StartPeer (not-running,
    //     0 describes, 0 spawns) AND dynamic scenarios (not-running) -> Run ends
    //     cleanly with SimulationEnd::Ended + ended_without_virtual_ecus (NOT Interrupted).
    // ------------------------------------------------------------------------
    {
        const ScopedEnv env_scope("VEHICLE_SIL_FAKE_DEVICE_SCOPE", unique_device_scope("final-stop"));
        const TempDir sub_dir(paths.scratch, "ext_final_ecu_stop");
        const fs::path& sub = sub_dir.path;
        InvocationTracker tracker(sub / "invocations");
        tracker.enable_in(sub);
        const fs::path creds = write_credentials_file(sub);
        const fs::path a_c0 = sub / "A_c0.csv";

        write_file_atomic(sub / "A.behaviour",
                          "pid\nstep-variables\nrange-variables\ntalk-id CAN0 0x101 std 8\nhear CAN1\n"
                          "hear-wall-log CAN0 " + process::shown_path(a_c0) + "\n");
        write_file_atomic(sub / "B.behaviour",
                          "pid\nstep-variables\nrange-variables\ntalk-id CAN1 0x202 std 8\n");

        write_ext_sim_yaml(sub, {"CAN0", "CAN1"},
                           {{.name = "A", .executable = paths.test_ecu, .enabled = true},
                            {.name = "B", .executable = paths.test_ecu, .enabled = false}});

        const launch::RunRequest asked = make_ext_run_request(
            sub, paths.connect_tools, {{"CAN0", "virtual:1"}, {"CAN1", "virtual:2"}},
            /*strict=*/true, /*allow_scenarios=*/true, creds);

        const launch::RunReport report = run_ext_with_driver(
            asked, "final-stop",
            [&](ExtRunDriverContext& dctx) {
                const std::shared_ptr<control::Hub> h = dctx.hub_latch.wait();
                auto channel = grpc::CreateChannel(dctx.sink.wait_control_addr(), grpc::InsecureChannelCredentials());
                auto stub = ControlService::NewStub(channel);

                eventually([&] { return count_echo_frames(a_c0, 0x101u) >= 6; }, "final-stop: A echoing CAN0");
                const control::PeerInfo a_info = connected_peer_of(*h, "A");
                const long a_pid = read_pid_file(sub / "A.pid");

                // Operator token stopping last remaining ECU must be rejected with admin-required.
                {
                    const StopPeerCallResult op_stop =
                        call_stop_peer(*stub, "A", a_info.connection_id, a_info.incarnation, 0, kOperatorToken);
                    require(op_stop.status.error_code() == grpc::StatusCode::PERMISSION_DENIED &&
                                op_stop.reason == "admin-required",
                            "final-stop: operator StopPeer(last ECU) expected PERMISSION_DENIED/admin-required, got "
                            "code=" +
                                std::to_string(static_cast<int>(op_stop.status.error_code())) +
                                " reason=" + op_stop.reason);
                    require(process_alive(a_pid), "final-stop: rejected operator StopPeer must leave A alive");
                }
                const std::size_t a_after_op_deny = count_echo_frames(a_c0, 0x101u);
                eventually([&] { return count_echo_frames(a_c0, 0x101u) >= a_after_op_deny + 5; },
                           "final-stop: A continues echoing CAN0 after operator denial");

                // Admin token stopping last remaining ECU succeeds and closes all intake immediately.
                {
                    const StopPeerCallResult adm_stop =
                        call_stop_peer(*stub, "A", a_info.connection_id, a_info.incarnation, 0, kAdminToken);
                    require(adm_stop.status.ok() && !adm_stop.reply.forced(),
                            "final-stop: admin StopPeer(A) failed: " + adm_stop.status.error_message());
                    eventually([&] { return !process_alive(a_pid); }, "final-stop: OS reap of A");
                }

                // Subsequent StartPeer(B) must fail with not-running (0 describes, 0 spawns).
                {
                    const StartPeerCallResult late_start = call_start_peer(*stub, "B", {}, 0, kAdminToken);
                    require(!late_start.status.ok() &&
                                ((late_start.status.error_code() == grpc::StatusCode::FAILED_PRECONDITION &&
                                  late_start.reason == "not-running") ||
                                 late_start.status.error_code() == grpc::StatusCode::UNAVAILABLE ||
                                 late_start.status.error_code() == grpc::StatusCode::CANCELLED),
                            "final-stop: StartPeer(B) after last-ECU stop expected not-running/unavailable, got code=" +
                                std::to_string(static_cast<int>(late_start.status.error_code())) +
                                " reason=" + late_start.reason);
                    require(tracker.count("B", "describe") == 0 && tracker.count("B", "spawn") == 0,
                            "final-stop: StartPeer(B) after last-ECU stop must have 0 describes and 0 spawns");
                }

                // Subsequent dynamic scenario submission must also be rejected with not-running.
                {
                    runner::DynamicScenarioRequest dyn;
                    dyn.command_id = 1;
                    dyn.yaml = "vehicle_sil_scenario: 2\n"
                               "steps:\n"
                               "  - set: { A.u: 1 }\n";
                    const runner::Command dyn_res = dctx.controls.submit_dynamic_scenario(dyn, "api");
                    require(!dyn_res.accepted && dyn_res.reason == "not-running",
                            "final-stop: dynamic scenario after last-ECU stop expected not-running, got accepted=" +
                                std::string(dyn_res.accepted ? "true" : "false") + " reason=" + dyn_res.reason);
                }
                // Do NOT call dctx.stop(): Run must terminate cleanly on its own.
            },
            /*expect_ok=*/true, /*stop_on_driver_exit=*/false);

        require(report.run.has_value() && report.run->end.simulation == runner::SimulationEnd::Ended &&
                    report.run->end.ended_without_virtual_ecus && report.run->end.interrupted_by.empty() &&
                    runner::end_reason(*report.run) == runner::EndReason::Completed,
                "final-stop: expected SimulationEnd::Ended + ended_without_virtual_ecus (Completed, not Interrupted), "
                "got message=" +
                    report.message());
    }

    // ------------------------------------------------------------------------
    // 4B. Active dynamic scenario exclusion on time-locked external CAN:
    //     While dynamic scenario is active: StartPeer & StopPeer fail with
    //     FAILED_PRECONDITION + scenario-running (0 spawns, A alive), while
    //     reads (Ping, ListPeers, GetSnapshot, GetValues) and Admin global Stop
    //     remain available.
    // ------------------------------------------------------------------------
    {
        const ScopedEnv env_scope("VEHICLE_SIL_FAKE_DEVICE_SCOPE", unique_device_scope("dyn-excl"));
        const TempDir sub_dir(paths.scratch, "ext_dyn_scenario_excl");
        const fs::path& sub = sub_dir.path;
        InvocationTracker tracker(sub / "invocations");
        tracker.enable_in(sub);
        const fs::path creds = write_credentials_file(sub);

        write_file_atomic(sub / "A.behaviour",
                          "pid\nstep-variables\nrange-variables\ntalk-id CAN0 0x101 std 8\nhear CAN1\n");
        write_file_atomic(sub / "B.behaviour",
                          "pid\nstep-variables\nrange-variables\ntalk-id CAN1 0x202 std 8\n");

        write_ext_sim_yaml(sub, {"CAN0", "CAN1"},
                           {{.name = "A", .executable = paths.test_ecu, .enabled = true},
                            {.name = "B", .executable = paths.test_ecu, .enabled = false}});

        const launch::RunRequest asked = make_ext_run_request(
            sub, paths.connect_tools, {{"CAN0", "virtual:1"}, {"CAN1", "virtual:2"}},
            /*strict=*/true, /*allow_scenarios=*/true, creds);

        const launch::RunReport report = run_ext_with_driver(
            asked, "dyn-excl",
            [&](ExtRunDriverContext& dctx) {
                const std::shared_ptr<control::Hub> h = dctx.hub_latch.wait();
                auto channel = grpc::CreateChannel(dctx.sink.wait_control_addr(), grpc::InsecureChannelCredentials());
                auto stub = ControlService::NewStub(channel);

                eventually([&] { return try_int_value(*h, "A", "step_count").value_or(0) >= 3; },
                           "dyn-excl: A stepping");
                const control::PeerInfo a_info = connected_peer_of(*h, "A");
                const long a_pid = read_pid_file(sub / "A.pid");

                // Submit long-running dynamic scenario on the running time-locked simulation.
                runner::DynamicScenarioRequest dyn;
                dyn.command_id = 1;
                dyn.yaml = "vehicle_sil_scenario: 2\n"
                           "steps:\n"
                           "  - set: { A.u: 9 }\n"
                           "  - after_ms: 60000\n"
                           "    expect: { A.u: 9 }\n";
                const runner::Command dyn_res = dctx.controls.submit_dynamic_scenario(dyn, "api");
                require(dyn_res.accepted && dctx.controls.state().scenario,
                        "dyn-excl: dynamic scenario must be accepted on time-locked run: " + dyn_res.reason + " " +
                            dyn_res.message);

                // StartPeer & StopPeer must both be rejected with scenario-running.
                {
                    const StartPeerCallResult sp = call_start_peer(*stub, "B", {}, 0, kOperatorToken);
                    require(sp.status.error_code() == grpc::StatusCode::FAILED_PRECONDITION &&
                                sp.reason == "scenario-running",
                            "dyn-excl: StartPeer during scenario expected scenario-running, got " + sp.reason);
                    require(tracker.count("B", "spawn") == 0,
                            "dyn-excl: rejected StartPeer during scenario must spawn 0 processes");

                    const StopPeerCallResult stp =
                        call_stop_peer(*stub, "A", a_info.connection_id, a_info.incarnation, 0, kAdminToken);
                    require(stp.status.error_code() == grpc::StatusCode::FAILED_PRECONDITION &&
                                stp.reason == "scenario-running",
                            "dyn-excl: StopPeer during scenario expected scenario-running, got " + stp.reason);
                    require(process_alive(a_pid), "dyn-excl: rejected StopPeer must leave A alive");
                }

                // Reads remain available while scenario is active.
                {
                    require(has_feature(call_ping(*stub, kViewerToken), "peer-control-v1"),
                            "dyn-excl: Viewer Ping must succeed during scenario");
                    const ListPeersReply lp = call_list_peers(*stub, kViewerToken);
                    require(find_peer_in_list(lp, "A").has_value(),
                            "dyn-excl: ListPeers must succeed during scenario");
                    const auto [gv_st, gv_rep] = call_get_values(*stub, "A", kViewerToken);
                    require(gv_st.ok() && gv_rep.has_values(),
                            "dyn-excl: GetValues must succeed during scenario");
                    const auto [gs_st, gs_rep] = call_get_snapshot(*stub, {"A"}, kViewerToken);
                    require(gs_st.ok() && gs_rep.values_size() == 1,
                            "dyn-excl: GetSnapshot must succeed during scenario");
                }

                // Global Stop: Operator denied, Admin succeeds.
                require(call_global_stop(*stub, "op denied", kOperatorToken).status.error_code() ==
                            grpc::StatusCode::PERMISSION_DENIED,
                        "dyn-excl: Operator global Stop must return PERMISSION_DENIED");
                require(call_global_stop(*stub, "admin stop during scenario", kAdminToken).status.ok(),
                        "dyn-excl: Admin global Stop must succeed during scenario");
            },
            /*expect_ok=*/false, /*stop_on_driver_exit=*/false);

        require(report.result() == launch::RunResult::Incomplete,
                "dyn-excl: expected Incomplete after Admin global Stop during dynamic scenario, got " +
                    report.message());
    }

    // ------------------------------------------------------------------------
    // 4C. Pure-SIL regression (no --connect, unlocked time):
    //     Stopping the last live ECU pauses at 0 ECUs (does NOT end Run) and
    //     still allows mid-run StartPeer rejoin + resume.
    // ------------------------------------------------------------------------
    {
        const TempDir sub_dir(paths.scratch, "pure_sil_zero_ecu_rejoin");
        const fs::path& sub = sub_dir.path;
        const fs::path creds = write_credentials_file(sub);

        write_file_atomic(sub / "A.behaviour", "pid\nstep-variables\ntalk-id CAN0 0x101 std 8\n");
        write_file_atomic(sub / "B.behaviour", "pid\nstep-variables\ntalk-id CAN0 0x201 std 8\n");
        write_ext_sim_yaml(sub, {"CAN0"},
                           {{.name = "A", .executable = paths.test_ecu, .enabled = true},
                            {.name = "B", .executable = paths.test_ecu, .enabled = false}});

        const launch::RunRequest asked = make_ext_run_request(
            sub, paths.connect_tools, /*connect=*/{}, /*strict=*/false, /*allow_scenarios=*/false, creds);

        const launch::RunReport report = run_ext_with_driver(
            asked, "pure-sil-rejoin",
            [&](ExtRunDriverContext& dctx) {
                const std::shared_ptr<control::Hub> h = dctx.hub_latch.wait();
                auto channel = grpc::CreateChannel(dctx.sink.wait_control_addr(), grpc::InsecureChannelCredentials());
                auto stub = ControlService::NewStub(channel);

                eventually([&] { return try_int_value(*h, "A", "step_count").value_or(0) >= 3; },
                           "pure-sil: A stepping");
                const control::PeerInfo a_info = connected_peer_of(*h, "A");
                const long a_pid = read_pid_file(sub / "A.pid");

                // Pure-SIL 0-ECU stop pauses without ending the Run (even with operator token).
                const StopPeerCallResult stop_a =
                    call_stop_peer(*stub, "A", a_info.connection_id, a_info.incarnation, 0, kOperatorToken);
                require(stop_a.status.ok() && !stop_a.reply.forced(),
                        "pure-sil: Operator StopPeer(last ECU) must succeed in unlocked pure-SIL: " +
                            stop_a.status.error_message());
                eventually([&] { return !process_alive(a_pid); }, "pure-sil: OS reap of A");
                eventually([&] { return dctx.controls.state().paused; },
                           "pure-sil: Run must pause at 0 ECUs instead of ending");

                // Rejoin with B via mid-run StartPeer while paused at 0 ECUs, then resume and verify steps.
                const StartPeerCallResult start_b = call_start_peer(*stub, "B", {}, 0, kOperatorToken);
                require(start_b.status.ok() && start_b.reply.connection_id() != 0,
                        "pure-sil: mid-run StartPeer(B) rejoin after 0-ECU pause failed: " +
                            start_b.status.error_message());
                const long b_pid = read_pid_file(sub / "B.pid");
                require(process_alive(b_pid), "pure-sil: rejoined B PID must be alive");

                apply_time_cmd(dctx.controls, runner::Command::make("resume"), "pure-sil: resume after rejoin");
                eventually([&] { return try_int_value(*h, "B", "step_count").value_or(0) >= 5; },
                           "pure-sil: rejoined B stepping after resume");

                require(call_global_stop(*stub, "pure-sil done", kAdminToken).status.ok(),
                        "pure-sil: Admin global Stop failed");
            },
            /*expect_ok=*/true, /*stop_on_driver_exit=*/false);

        require(report.ok() && report.run.has_value() && !report.run->end.ended_without_virtual_ecus,
                "pure-sil: expected clean operator-stopped Run, got " + report.message());
    }
}

} // namespace

static int run_case(int argc, char** argv)
{
    if (argc != 7)
    {
        std::fprintf(stderr,
                     "usage: %s <test ECU> <diagnostic ECU> <connect_tools dir> <scratch dir> <process helper> <part>\n",
                     argv[0]);
        return 2;
    }
    const TestPaths paths{
        .test_ecu = process::path_from_utf8(argv[1]),
        .diagnostic_ecu = process::path_from_utf8(argv[2]),
        .connect_tools = process::path_from_utf8(argv[3]),
        .scratch = process::path_from_utf8(argv[4]),
        .helper = process::path_from_utf8(argv[5]),
    };
    const std::string part = argv[6];
    fs::create_directories(paths.scratch);

    try
    {
        if (part == "multi_bus_add_restart_swap_and_initial_inputs")
        {
            multi_bus_add_restart_swap_and_initial_inputs(paths);
        }
        else if (part == "three_bus_mixed_virtual_and_heavy_first_step_contrast")
        {
            three_bus_mixed_virtual_and_heavy_first_step_contrast(paths);
        }
        else if (part == "diagnostic_ecu_and_failure_recovery_boundaries")
        {
            diagnostic_ecu_and_failure_recovery_boundaries(paths);
        }
        else if (part == "final_ecu_stop_closure_scenario_exclusion_and_pure_sil_regression")
        {
            final_ecu_stop_closure_scenario_exclusion_and_pure_sil_regression(paths);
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
    vehicle_sil::test::FailureTrace capture("launch_external_can_late_join", argc > 1 ? argv[argc - 1] : "unknown");
    return capture.finish(run_case(argc, argv));
}
