// SPDX-License-Identifier: MIT
//
// Shared gRPC control-client helpers for mid-run individual ECU late-join integration tests.
#pragma once

#include "launch_late_join_support.hpp"

#include "vehicle_sil/control/v1/control.grpc.pb.h"
#include "vehicle_sil/control_grpc/server.hpp"
#include <grpcpp/grpcpp.h>

#include <algorithm>
#include <chrono>
#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <variant>
#include <vector>

namespace vehicle_sil::launch_late_join_grpc_test {

using vehicle_sil::control::v1::ControlService;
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
using vehicle_sil::control::v1::TimeState;
using vehicle_sil::control::v1::WriteReply;
using vehicle_sil::control::v1::WriteRequest;

inline std::string trailing_reason(const grpc::ClientContext& ctx)
{
    const auto& trailing = ctx.GetServerTrailingMetadata();
    const auto it = trailing.find(control_grpc::kRefusalReasonKey);
    return it == trailing.end() ? std::string() : std::string(it->second.data(), it->second.size());
}

inline void prepare_client_ctx(grpc::ClientContext& ctx,
                               std::chrono::milliseconds deadline = std::chrono::seconds(45),
                               const std::string& token = {})
{
    ctx.set_deadline(std::chrono::system_clock::now() + launch_late_join_test::scaled_timeout(deadline));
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

inline PingReply call_ping(ControlService::Stub& stub, const std::string& token = {})
{
    grpc::ClientContext ctx;
    prepare_client_ctx(ctx, std::chrono::seconds(20), token);
    PingRequest req;
    req.set_text("hello");
    PingReply rep;
    const grpc::Status st = stub.Ping(&ctx, req, &rep);
    launch_late_join_test::require(st.ok(), "Ping RPC failed: " + st.error_message());
    return rep;
}

inline bool has_feature(const PingReply& rep, std::string_view feature)
{
    return std::find(rep.features().begin(), rep.features().end(), feature) != rep.features().end();
}

inline ListPeersReply call_list_peers(ControlService::Stub& stub, const std::string& token = {})
{
    grpc::ClientContext ctx;
    prepare_client_ctx(ctx, std::chrono::seconds(20), token);
    ListPeersReply rep;
    const grpc::Status st = stub.ListPeers(&ctx, ListPeersRequest{}, &rep);
    launch_late_join_test::require(st.ok(), "ListPeers RPC failed: " + st.error_message());
    return rep;
}

inline std::optional<PeerInfo> find_peer_in_list(const ListPeersReply& rep, std::string_view peer)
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

inline StartPeerCallResult call_start_peer(ControlService::Stub& stub, const std::string& peer,
                                           const std::vector<control::Write>& initial_inputs = {},
                                           std::uint32_t timeout_ms = 0, const std::string& token = {},
                                           grpc::ClientContext* external_ctx = nullptr)
{
    grpc::ClientContext owned_ctx;
    grpc::ClientContext& ctx = external_ctx != nullptr ? *external_ctx : owned_ctx;
    if (external_ctx == nullptr)
    {
        prepare_client_ctx(ctx, std::chrono::seconds(60), token);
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

inline StopPeerCallResult call_stop_peer(ControlService::Stub& stub, const std::string& peer,
                                         std::uint64_t connection_id, const std::string& incarnation,
                                         std::uint32_t timeout_ms = 0, const std::string& token = {})
{
    grpc::ClientContext ctx;
    prepare_client_ctx(ctx, std::chrono::seconds(60), token);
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

inline WriteBoundCallResult call_write_bound_int(ControlService::Stub& stub, const std::string& peer,
                                                 const std::string& var_name, std::int64_t value,
                                                 std::uint64_t connection_id, const std::string& incarnation,
                                                 const std::string& token = {})
{
    grpc::ClientContext ctx;
    prepare_client_ctx(ctx, std::chrono::seconds(20), token);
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

inline GrpcCallStatus call_global_stop(ControlService::Stub& stub, const std::string& reason_text = "test stop",
                                       const std::string& token = {})
{
    grpc::ClientContext ctx;
    prepare_client_ctx(ctx, std::chrono::seconds(20), token);
    StopRequest req;
    req.set_reason(reason_text);
    TimeState rep;
    const grpc::Status st = stub.Stop(&ctx, req, &rep);
    return GrpcCallStatus{st, trailing_reason(ctx)};
}

} // namespace vehicle_sil::launch_late_join_grpc_test
