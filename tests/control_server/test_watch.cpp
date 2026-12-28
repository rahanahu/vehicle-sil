// SPDX-License-Identifier: MIT
//
// What a Watch leaves out when it asks: the operations of the clients it names
// (WatchRequest.operation_clients_excluded). The hub is fed by the test.
#include "test_harness.hpp"

#include "vehicle_sil/control/v1/control.grpc.pb.h"
#include "vehicle_sil/control_grpc/server.hpp"

#include <grpcpp/grpcpp.h>

#include <chrono>
#include <memory>
#include <string>
#include <thread>
#include <vector>

namespace {

using namespace std::chrono_literals;
using namespace vehicle_sil;
namespace v1 = vehicle_sil::control::v1;

/// The next operation the watch sends (an empty update if the stream ends first).
v1::Update next_operation(grpc::ClientReader<v1::Update>& reader)
{
    v1::Update u;
    while (reader.Read(&u))
    {
        if (u.has_operation())
        {
            return u;
        }
    }
    return {};
}

} // namespace

TEST_CASE(control_server_a_watch_leaves_out_the_operations_of_the_clients_it_names)
{
    control_grpc::ControlServer server({.listen = "127.0.0.1:0"});
    const auto stub = v1::ControlService::NewStub(
        grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()), grpc::InsecureChannelCredentials()));
    // A watch of the operations, read past its initial updates.
    const auto open = [&](grpc::ClientContext& context, const std::vector<std::string>& excluded) {
        context.set_deadline(std::chrono::system_clock::now() + 30s);
        v1::WatchRequest request;
        request.set_operations(true);
        for (const auto& client : excluded)
        {
            request.add_operation_clients_excluded(client);
        }
        auto reader = stub->Watch(&context, request);
        v1::Update u;
        while (reader->Read(&u) && !u.has_initial_done())
        {
        }
        return reader;
    };
    grpc::ClientContext every_context;
    grpc::ClientContext without_context;
    auto every = open(every_context, {});
    auto without = open(without_context, {"scenario"});

    // The launcher's scenario writes into the hub as the client "scenario"; then a client over gRPC.
    control::OperationRequest scenario_write;
    scenario_write.writes = {{"Nobody", "x", 1.0}};
    scenario_write.client = "scenario";
    const auto by_scenario = server.hub().write(scenario_write);
    grpc::ClientContext write_context;
    v1::WriteRequest write;
    auto* w = write.add_writes();
    w->set_peer("Nobody");
    w->set_name("x");
    w->mutable_value()->set_d(1.0);
    v1::WriteReply written;
    CHECK(stub->Write(&write_context, write, &written).ok());

    const auto first = next_operation(*every);
    CHECK(first.operation().seq() == by_scenario && first.operation().client() == "scenario");
    CHECK(next_operation(*every).operation().seq() == written.seq());
    // The other one gets the client's alone.
    const auto only = next_operation(*without);
    CHECK(only.operation().seq() == written.seq());
    CHECK(only.operation().client() != "scenario");

    every_context.TryCancel();
    without_context.TryCancel();
    static_cast<void>(every->Finish());
    static_cast<void>(without->Finish());
}

TEST_CASE(control_server_shutdown_wakes_active_watches_promptly)
{
    // Active Watch streams block inside Subscription::poll(64, 100ms). Shutting the server down
    // must close those subscriptions so shutdown() returns well before the 100 ms poll timeout
    // instead of stalling every cycle.
    constexpr int kCycles = 5;
    std::chrono::steady_clock::duration total_shutdown{};
    for (int i = 0; i < kCycles; ++i)
    {
        control_grpc::ControlServer server({.listen = "127.0.0.1:0"});
        const auto stub = v1::ControlService::NewStub(
            grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()), grpc::InsecureChannelCredentials()));
        grpc::ClientContext ctx1;
        grpc::ClientContext ctx2;
        ctx1.set_deadline(std::chrono::system_clock::now() + 30s);
        ctx2.set_deadline(std::chrono::system_clock::now() + 30s);
        v1::WatchRequest req;
        req.set_operations(true);
        auto r1 = stub->Watch(&ctx1, req);
        auto r2 = stub->Watch(&ctx2, req);
        v1::Update u;
        while (r1->Read(&u) && !u.has_initial_done()) {}
        while (r2->Read(&u) && !u.has_initial_done()) {}

        // Drain both streams concurrently while shutting down so neither side blocks on write buffers.
        std::thread drain1([&] {
            v1::Update next;
            while (r1->Read(&next)) {}
            static_cast<void>(r1->Finish());
        });
        std::thread drain2([&] {
            v1::Update next;
            while (r2->Read(&next)) {}
            static_cast<void>(r2->Finish());
        });

        const auto began = std::chrono::steady_clock::now();
        server.shutdown();
        total_shutdown += std::chrono::steady_clock::now() - began;

        drain1.join();
        drain2.join();
    }
    // Without waking the 100 ms Subscription::poll(), 5 cycles take ~500 ms minimum.
    CHECK(total_shutdown < vehicle_sil::test::scaled_timeout(300ms));
}

TEST_CASE(control_server_shutdown_concurrent_with_opening_watches_is_safe)
{
    // Opening a Watch while shutdown() is in progress must neither hang nor race under TSan/ASan.
    for (int i = 0; i < 5; ++i)
    {
        control_grpc::ControlServer server({.listen = "127.0.0.1:0"});
        const auto stub = v1::ControlService::NewStub(
            grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()), grpc::InsecureChannelCredentials()));
        std::thread opener([&] {
            grpc::ClientContext ctx;
            ctx.set_deadline(std::chrono::system_clock::now() + 10s);
            auto reader = stub->Watch(&ctx, v1::WatchRequest{});
            v1::Update u;
            while (reader->Read(&u)) {}
            static_cast<void>(reader->Finish());
        });
        std::this_thread::sleep_for(2ms);
        server.shutdown();
        opener.join();
    }
}

TEST_CASE(control_server_watch_start_catalog_and_peer_connection_id)
{
    struct NoopLink final : control::AgentLink
    {
        bool send(const control::Command&) override { return true; }
    };

    // 1. PeerInfo.connection_id on ListPeers and Watch (including same-incarnation reconnect),
    //    opt-in vs opt-out Watch, before vs after publish, re-subscribe, and non-starvation under churn.
    {
        control_grpc::ControlServer server({.listen = "127.0.0.1:0"});
        const auto stub = v1::ControlService::NewStub(
            grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()), grpc::InsecureChannelCredentials()));

        control::PeerHello engine;
        engine.participant = "Engine";
        engine.incarnation = "inc-1";
        control::VariableInfo rpm_var;
        rpm_var.name = "rpm";
        rpm_var.type = control::ValueType::Real;
        rpm_var.causality = control::Causality::Output;
        engine.schema = {rpm_var};
        const auto c1 = server.hub().agent_connected(engine, std::make_shared<NoopLink>());
        CHECK(c1 != 0);

        // ListPeers exposes non-zero connection_id.
        {
            grpc::ClientContext ctx;
            v1::ListPeersReply reply;
            CHECK(stub->ListPeers(&ctx, v1::ListPeersRequest{}, &reply).ok());
            CHECK_EQ(reply.peers_size(), 1);
            CHECK(reply.peers(0).has_agent());
            CHECK_EQ(reply.peers(0).connection_id(), c1);
        }

        // Open opt-in and opt-out watches BEFORE publication.
        grpc::ClientContext ctx_in;
        grpc::ClientContext ctx_out;
        ctx_in.set_deadline(std::chrono::system_clock::now() + vehicle_sil::test::scaled_timeout(30s));
        ctx_out.set_deadline(std::chrono::system_clock::now() + vehicle_sil::test::scaled_timeout(30s));
        v1::WatchRequest req_in;
        req_in.set_start_catalog(true);
        v1::WatchRequest req_out;
        req_out.set_start_catalog(false);
        auto r_in = stub->Watch(&ctx_in, req_in);
        auto r_out = stub->Watch(&ctx_out, req_out);

        v1::Update u;
        bool saw_peer_in = false;
        while (r_in->Read(&u) && !u.has_initial_done())
        {
            CHECK(!u.has_initial());
            if (u.has_peer() && u.peer().participant() == "Engine")
            {
                CHECK_EQ(u.peer().connection_id(), c1);
                saw_peer_in = true;
            }
        }
        CHECK(saw_peer_in);
        while (r_out->Read(&u) && !u.has_initial_done())
        {
            CHECK(!u.has_initial());
        }

        // Publish StartCatalog while opt-in watch is blocked in Read() -> wakes immediately via CV.
        control::StartCatalog cat;
        cat.rows = {control::StartCatalogRow{"Engine", c1, ""}, control::StartCatalogRow{"Dash", 0, "not-confirmed"}};
        const auto pub_at = std::chrono::steady_clock::now();
        CHECK(server.hub().publish_start_catalog(cat));

        v1::Update cat_u;
        CHECK(r_in->Read(&cat_u));
        const auto wake_dt = std::chrono::steady_clock::now() - pub_at;
        CHECK(cat_u.has_initial());
        CHECK_EQ(cat_u.initial().rows_size(), 2);
        CHECK(cat_u.initial().rows(0).peer() == "Engine");
        CHECK_EQ(cat_u.initial().rows(0).connection(), c1);
        CHECK(cat_u.initial().rows(0).reason().empty());
        CHECK(cat_u.initial().rows(1).peer() == "Dash");
        CHECK_EQ(cat_u.initial().rows(1).connection(), std::uint64_t{0});
        CHECK(cat_u.initial().rows(1).reason() == "not-confirmed");
        CHECK(wake_dt < vehicle_sil::test::scaled_timeout(1s));

        // Same-incarnation reconnect updates connection_id on both Watch and ListPeers without changing frozen StartCatalog.
        const auto c2 = server.hub().agent_connected(engine, std::make_shared<NoopLink>());
        CHECK(c2 != 0 && c2 != c1);
        v1::Update peer_out;
        CHECK(r_out->Read(&peer_out));
        CHECK(!peer_out.has_initial());
        CHECK(peer_out.has_peer());
        CHECK(peer_out.peer().participant() == "Engine");
        CHECK_EQ(peer_out.peer().connection_id(), c2);

        // Late opt-in subscriber (and re-subscriber) receives PeerInfo before frozen StartCatalog (still c1!), then initial_done.
        for (int attempt = 0; attempt < 2; ++attempt)
        {
            grpc::ClientContext late_ctx;
            late_ctx.set_deadline(std::chrono::system_clock::now() + vehicle_sil::test::scaled_timeout(30s));
            auto late = stub->Watch(&late_ctx, req_in);
            int peer_idx = -1;
            int cat_idx = -1;
            int idx = 0;
            v1::Update lu;
            while (late->Read(&lu) && !lu.has_initial_done())
            {
                if (lu.has_peer() && lu.peer().participant() == "Engine")
                {
                    CHECK_EQ(lu.peer().connection_id(), c2);
                    peer_idx = idx;
                }
                else if (lu.has_initial())
                {
                    CHECK_EQ(cat_idx, -1); // delivered at most once
                    CHECK_EQ(lu.initial().rows_size(), 2);
                    CHECK_EQ(lu.initial().rows(0).connection(), c1); // frozen, never patched to c2!
                    cat_idx = idx;
                }
                ++idx;
            }
            CHECK(peer_idx >= 0 && cat_idx > peer_idx);
            late_ctx.TryCancel();
            while (late->Read(&lu)) {}
            static_cast<void>(late->Finish());
        }

        // Opt-out watch opening AFTER publication also never receives Update.initial.
        {
            grpc::ClientContext late_out_ctx;
            late_out_ctx.set_deadline(std::chrono::system_clock::now() + vehicle_sil::test::scaled_timeout(30s));
            auto late_out = stub->Watch(&late_out_ctx, req_out);
            v1::Update lo;
            while (late_out->Read(&lo) && !lo.has_initial_done())
            {
                CHECK(!lo.has_initial());
            }
            late_out_ctx.TryCancel();
            while (late_out->Read(&lo)) {}
            static_cast<void>(late_out->Finish());
        }

        ctx_in.TryCancel();
        ctx_out.TryCancel();
        while (r_in->Read(&u)) {}
        while (r_out->Read(&u)) {}
        static_cast<void>(r_in->Finish());
        static_cast<void>(r_out->Finish());
    }

    // 2. Empty expected set E preserves Update.initial message presence (rows = []).
    {
        control_grpc::ControlServer server({.listen = "127.0.0.1:0"});
        const auto stub = v1::ControlService::NewStub(
            grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()), grpc::InsecureChannelCredentials()));
        CHECK(server.hub().publish_start_catalog(control::StartCatalog{}));

        grpc::ClientContext ctx;
        ctx.set_deadline(std::chrono::system_clock::now() + vehicle_sil::test::scaled_timeout(30s));
        v1::WatchRequest req;
        req.set_start_catalog(true);
        auto reader = stub->Watch(&ctx, req);
        v1::Update u;
        bool saw_empty_initial = false;
        while (reader->Read(&u) && !u.has_initial_done())
        {
            if (u.has_initial())
            {
                CHECK_EQ(u.initial().rows_size(), 0);
                saw_empty_initial = true;
            }
        }
        CHECK(saw_empty_initial);
        ctx.TryCancel();
        while (reader->Read(&u)) {}
        static_cast<void>(reader->Finish());
    }

    // 3. Non-starvation on Watch under >64 unrelated peers churning continuously.
    {
        control_grpc::ControlServer server({.listen = "127.0.0.1:0"});
        const auto stub = v1::ControlService::NewStub(
            grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()), grpc::InsecureChannelCredentials()));

        grpc::ClientContext ctx;
        ctx.set_deadline(std::chrono::system_clock::now() + vehicle_sil::test::scaled_timeout(30s));
        v1::WatchRequest req;
        req.set_start_catalog(true);
        auto reader = stub->Watch(&ctx, req);
        v1::Update u;
        while (reader->Read(&u) && !u.has_initial_done()) {}

        // Queue >64 unrelated peer updates and publish StartCatalog.
        for (int i = 0; i < 80; ++i)
        {
            control::PeerHello h{"Churn" + std::to_string(i), "i1", {}};
            static_cast<void>(server.hub().agent_connected(h, std::make_shared<NoopLink>()));
        }
        CHECK(server.hub().publish_start_catalog(control::StartCatalog{{control::StartCatalogRow{"Churn0", 1, ""}}}));

        bool saw_initial = false;
        int seen_updates = 0;
        while (seen_updates < 120 && reader->Read(&u))
        {
            ++seen_updates;
            if (u.has_initial())
            {
                saw_initial = true;
                CHECK_EQ(u.initial().rows_size(), 1);
                break;
            }
        }
        CHECK(saw_initial);
        ctx.TryCancel();
        while (reader->Read(&u)) {}
        static_cast<void>(reader->Finish());
    }
}

TEST_CASE(control_server_watch_and_list_peers_expose_first_step_latch)
{
    struct NoopLink final : control::AgentLink
    {
        bool send(const control::Command&) override { return true; }
    };

    control_grpc::ControlServer server({.listen = "127.0.0.1:0"});
    const auto stub = v1::ControlService::NewStub(
        grpc::CreateChannel("127.0.0.1:" + std::to_string(server.port()), grpc::InsecureChannelCredentials()));

    server.hub().retain_incarnation_history("Late");
    CHECK(server.hub().expect_late_join("Late"));

    control::VariableInfo rpm_var;
    rpm_var.name = "rpm";
    rpm_var.type = control::ValueType::Real;
    rpm_var.causality = control::Causality::Output;

    control::PeerHello late;
    late.participant = "Late";
    late.incarnation = "late-inc-1";
    late.schema = {rpm_var};
    late.virtual_time = true;
    late.step = 10ms;
    const auto c1 = server.hub().agent_connected(late, std::make_shared<NoopLink>());
    CHECK(c1 != 0);

    control::PeerHello zero_peer;
    zero_peer.participant = "OriginZero";
    zero_peer.incarnation = "zero-inc-1";
    zero_peer.schema = {rpm_var};
    zero_peer.virtual_time = true;
    zero_peer.step = 10ms;
    const auto z1 = server.hub().agent_connected(zero_peer, std::make_shared<NoopLink>());
    CHECK(z1 != 0);

    // Before first sample: ListPeers reports unobserved first_step_ns with distinct origins.
    {
        grpc::ClientContext ctx;
        v1::ListPeersReply reply;
        CHECK(stub->ListPeers(&ctx, v1::ListPeersRequest{}, &reply).ok());
        CHECK_EQ(reply.peers_size(), 2);
        for (const auto& p : reply.peers())
        {
            CHECK(!p.has_first_step_ns());
            if (p.participant() == "Late")
            {
                CHECK(p.first_step_origin() == v1::FIRST_STEP_ORIGIN_UNKNOWN);
            }
            else
            {
                CHECK(p.participant() == "OriginZero");
                CHECK(p.first_step_origin() == v1::FIRST_STEP_ORIGIN_ZERO);
            }
        }
    }

    // Open Watch with values=true and drain initial updates.
    grpc::ClientContext watch_ctx;
    watch_ctx.set_deadline(std::chrono::system_clock::now() + vehicle_sil::test::scaled_timeout(30s));
    v1::WatchRequest req;
    req.set_values(true);
    auto reader = stub->Watch(&watch_ctx, req);
    v1::Update u;
    while (reader->Read(&u) && !u.has_initial_done())
    {
        if (u.has_peer() && u.peer().participant() == "Late")
        {
            CHECK(!u.peer().has_first_step_ns());
            CHECK(u.peer().first_step_origin() == v1::FIRST_STEP_ORIGIN_UNKNOWN);
        }
    }

    // First sample (seq == 1) at 805 ms latches first_step in Hub without adding an extra
    // PeerInfo push on existing Watch (preserving existing notification cadence / order).
    server.hub().agent_values(c1, control::Snapshot{SimTime{} + 805ms, 1, {control::Value{100.0}}});
    bool saw_late_seq1_values = false;
    while (!saw_late_seq1_values && reader->Read(&u))
    {
        CHECK(!(u.has_peer() && u.peer().participant() == "Late"));
        if (u.has_values() && u.values().peer() == "Late" && u.values().snapshot().sequence() == 1)
        {
            CHECK_EQ(u.values().snapshot().time_ns(), std::int64_t{805'000'000});
            saw_late_seq1_values = true;
        }
    }
    CHECK(saw_late_seq1_values);

    // Subsequent sample (seq == 2) delivers PeerValues without emitting any extra PeerInfo update.
    server.hub().agent_values(c1, control::Snapshot{SimTime{} + 815ms, 2, {control::Value{200.0}}});
    bool saw_late_seq2_values = false;
    while (!saw_late_seq2_values && reader->Read(&u))
    {
        CHECK(!(u.has_peer() && u.peer().participant() == "Late"));
        if (u.has_values() && u.values().peer() == "Late" && u.values().snapshot().sequence() == 2)
        {
            CHECK_EQ(u.values().snapshot().time_ns(), std::int64_t{815'000'000});
            saw_late_seq2_values = true;
        }
    }
    CHECK(saw_late_seq2_values);

    // Observed 0 ns on OriginZero latches first_step_ns == 0 with presence, also with no extra Watch PeerInfo push.
    server.hub().agent_values(z1, control::Snapshot{SimTime{}, 1, {control::Value{10.0}}});
    bool saw_zero_seq1_values = false;
    while (!saw_zero_seq1_values && reader->Read(&u))
    {
        CHECK(!(u.has_peer() && u.peer().participant() == "OriginZero"));
        if (u.has_values() && u.values().peer() == "OriginZero" && u.values().snapshot().sequence() == 1)
        {
            CHECK_EQ(u.values().snapshot().time_ns(), std::int64_t{0});
            saw_zero_seq1_values = true;
        }
    }
    CHECK(saw_zero_seq1_values);

    // ListPeers immediately reflects latched first_step_ns (805 ms and observed 0 ns with presence).
    {
        grpc::ClientContext ctx;
        v1::ListPeersReply reply;
        CHECK(stub->ListPeers(&ctx, v1::ListPeersRequest{}, &reply).ok());
        bool found_late = false;
        bool found_zero = false;
        for (const auto& p : reply.peers())
        {
            if (p.participant() == "Late")
            {
                CHECK_EQ(p.connection_id(), c1);
                CHECK(p.has_first_step_ns());
                CHECK_EQ(p.first_step_ns(), std::int64_t{805'000'000});
                CHECK(p.first_step_origin() == v1::FIRST_STEP_ORIGIN_UNKNOWN);
                found_late = true;
            }
            else if (p.participant() == "OriginZero")
            {
                CHECK_EQ(p.connection_id(), z1);
                CHECK(p.has_first_step_ns());
                CHECK_EQ(p.first_step_ns(), std::int64_t{0});
                CHECK(p.first_step_origin() == v1::FIRST_STEP_ORIGIN_ZERO);
                found_zero = true;
            }
        }
        CHECK(found_late && found_zero);
    }

    // A new Watch subscriber joining after seq == 1 receives latched first_step_ns in its initial PeerInfo snapshot.
    {
        grpc::ClientContext late_watch_ctx;
        late_watch_ctx.set_deadline(std::chrono::system_clock::now() + vehicle_sil::test::scaled_timeout(30s));
        v1::WatchRequest late_req;
        late_req.set_values(false);
        auto late_reader = stub->Watch(&late_watch_ctx, late_req);
        v1::Update lu;
        bool init_late = false;
        bool init_zero = false;
        while (late_reader->Read(&lu) && !lu.has_initial_done())
        {
            if (lu.has_peer() && lu.peer().participant() == "Late")
            {
                CHECK(lu.peer().has_first_step_ns());
                CHECK_EQ(lu.peer().first_step_ns(), std::int64_t{805'000'000});
                CHECK(lu.peer().first_step_origin() == v1::FIRST_STEP_ORIGIN_UNKNOWN);
                init_late = true;
            }
            else if (lu.has_peer() && lu.peer().participant() == "OriginZero")
            {
                CHECK(lu.peer().has_first_step_ns());
                CHECK_EQ(lu.peer().first_step_ns(), std::int64_t{0});
                CHECK(lu.peer().first_step_origin() == v1::FIRST_STEP_ORIGIN_ZERO);
                init_zero = true;
            }
        }
        CHECK(init_late && init_zero);
        late_watch_ctx.TryCancel();
        while (late_reader->Read(&lu)) {}
        static_cast<void>(late_reader->Finish());
    }

    // Disconnect preserves observed first_step_ns on Watch (connected == false) and ListPeers.
    server.hub().agent_disconnected(c1);
    bool saw_disconnect = false;
    while (!saw_disconnect && reader->Read(&u))
    {
        if (u.has_peer() && u.peer().participant() == "Late")
        {
            CHECK_EQ(u.peer().connection_id(), c1);
            CHECK(u.peer().incarnation() == "late-inc-1");
            CHECK(!u.peer().connected());
            CHECK(u.peer().has_first_step_ns());
            CHECK_EQ(u.peer().first_step_ns(), std::int64_t{805'000'000});
            CHECK(u.peer().first_step_origin() == v1::FIRST_STEP_ORIGIN_UNKNOWN);
            saw_disconnect = true;
        }
    }
    CHECK(saw_disconnect);

    // Same-incarnation reconnect preserves observed first_step_ns across the new connection_id on
    // both Watch and ListPeers, and subsequent samples do not emit extra PeerInfo updates.
    const auto c2 = server.hub().agent_connected(late, std::make_shared<NoopLink>());
    CHECK(c2 != 0 && c2 != c1);
    bool saw_reconnect = false;
    while (!saw_reconnect && reader->Read(&u))
    {
        if (u.has_peer() && u.peer().participant() == "Late")
        {
            CHECK_EQ(u.peer().connection_id(), c2);
            CHECK(u.peer().incarnation() == "late-inc-1");
            CHECK(u.peer().connected());
            CHECK(u.peer().has_first_step_ns());
            CHECK_EQ(u.peer().first_step_ns(), std::int64_t{805'000'000});
            CHECK(u.peer().first_step_origin() == v1::FIRST_STEP_ORIGIN_UNKNOWN);
            saw_reconnect = true;
        }
    }
    CHECK(saw_reconnect);
    server.hub().agent_values(c2, control::Snapshot{SimTime{} + 825ms, 3, {control::Value{300.0}}});
    bool saw_reconnect_values = false;
    while (!saw_reconnect_values && reader->Read(&u))
    {
        CHECK(!(u.has_peer() && u.peer().participant() == "Late"));
        if (u.has_values() && u.values().peer() == "Late" && u.values().snapshot().sequence() == 3)
        {
            saw_reconnect_values = true;
        }
    }
    CHECK(saw_reconnect_values);

    // Same-name restart (new incarnation after expect_late_join) clears first_step_ns on Watch/ListPeers,
    // and latches the new generation's actual first step (915 ms) on seq == 1 without an extra PeerInfo push.
    server.hub().agent_disconnected(c2);
    bool saw_disc2 = false;
    while (!saw_disc2 && reader->Read(&u))
    {
        if (u.has_peer() && u.peer().participant() == "Late" && !u.peer().connected())
        {
            saw_disc2 = true;
        }
    }
    CHECK(saw_disc2);
    static_cast<void>(server.hub().expect_late_join("Late"));
    control::PeerHello late_gen2 = late;
    late_gen2.incarnation = "late-inc-2";
    const auto c3 = server.hub().agent_connected(late_gen2, std::make_shared<NoopLink>());
    CHECK(c3 != 0 && c3 != c2);
    bool saw_gen2_connect = false;
    while (!saw_gen2_connect && reader->Read(&u))
    {
        if (u.has_peer() && u.peer().participant() == "Late")
        {
            CHECK_EQ(u.peer().connection_id(), c3);
            CHECK(u.peer().incarnation() == "late-inc-2");
            CHECK(u.peer().connected());
            CHECK(!u.peer().has_first_step_ns());
            CHECK(u.peer().first_step_origin() == v1::FIRST_STEP_ORIGIN_UNKNOWN);
            saw_gen2_connect = true;
        }
    }
    CHECK(saw_gen2_connect);

    server.hub().agent_values(c3, control::Snapshot{SimTime{} + 915ms, 1, {control::Value{400.0}}});
    bool saw_gen2_seq1 = false;
    while (!saw_gen2_seq1 && reader->Read(&u))
    {
        CHECK(!(u.has_peer() && u.peer().participant() == "Late"));
        if (u.has_values() && u.values().peer() == "Late" && u.values().snapshot().sequence() == 1)
        {
            CHECK_EQ(u.values().snapshot().time_ns(), std::int64_t{915'000'000});
            saw_gen2_seq1 = true;
        }
    }
    CHECK(saw_gen2_seq1);

    {
        grpc::ClientContext ctx;
        v1::ListPeersReply reply;
        CHECK(stub->ListPeers(&ctx, v1::ListPeersRequest{}, &reply).ok());
        bool found_late = false;
        bool found_zero = false;
        for (const auto& p : reply.peers())
        {
            if (p.participant() == "Late")
            {
                CHECK_EQ(p.connection_id(), c3);
                CHECK(p.incarnation() == "late-inc-2");
                CHECK(p.has_first_step_ns());
                CHECK_EQ(p.first_step_ns(), std::int64_t{915'000'000});
                CHECK(p.first_step_origin() == v1::FIRST_STEP_ORIGIN_UNKNOWN);
                found_late = true;
            }
            else if (p.participant() == "OriginZero")
            {
                CHECK_EQ(p.connection_id(), z1);
                CHECK(p.has_first_step_ns());
                CHECK_EQ(p.first_step_ns(), std::int64_t{0});
                CHECK(p.first_step_origin() == v1::FIRST_STEP_ORIGIN_ZERO);
                found_zero = true;
            }
        }
        CHECK(found_late && found_zero);
    }

    watch_ctx.TryCancel();
    while (reader->Read(&u)) {}
    static_cast<void>(reader->Finish());
}
