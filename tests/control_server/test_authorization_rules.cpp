// SPDX-License-Identifier: MIT
//
// The server's authorization table against the services in the proto: an RPC added without a
// rule, or a rule left behind for a removed RPC, fails here.
#include "test_harness.hpp"

#include "auth.hpp"
#include "vehicle_sil/control/v1/control.grpc.pb.h"

#include <cstdio>
#include <set>
#include <string>
#include <utility>

namespace {
namespace v1 = vehicle_sil::control::v1;
using namespace vehicle_sil::control_grpc::detail;
} // namespace

TEST_CASE(control_server_local_peer_requires_the_runs_unique_gui_operator)
{
    using namespace vehicle_sil::control_grpc;
    SecurityOptions security;
    security.credentials = {{"gui", "gui-test-token-0001", Role::Operator},
                            {"sdk", "sdk-test-token-0002", Role::Operator},
                            {"gui", "admin-test-token-03", Role::Admin}};
    const Authorizer auth(security);
    const auto allowed = [&](const Authorizer::Metadata& metadata, std::string_view name, std::string_view run) {
        const auto who = auth.identify(metadata);
        return who && auth.allows_local_peer(*who, name, run, metadata);
    };
    Authorizer::Metadata gui{{"authorization", "Bearer gui-test-token-0001"}};
    const Authorizer::Metadata sdk{{"authorization", "Bearer sdk-test-token-0002"}, {kRunKey, "R"}};
    const Authorizer::Metadata admin{{"authorization", "Bearer admin-test-token-03"}, {kRunKey, "R"}};
    CHECK(!allowed(gui, "gui", "R"));
    gui.emplace(kRunKey, "R");
    CHECK(!allowed(gui, "gui", "S"));
    CHECK(!allowed(gui, "", "R"));
    CHECK(!allowed(admin, "gui", "R"));
    CHECK(!allowed(sdk, "gui", "R"));
    const auto caller = auth.identify(sdk);
    CHECK(caller && allows(*caller, Role::Operator)); // ordinary registered starts remain available
    CHECK(allowed(gui, "gui", "R"));

    auto repeated = gui;
    repeated.emplace(kRunKey, "S");
    CHECK(!allowed(repeated, "gui", "R"));
    repeated = gui;
    repeated.emplace("authorization", "Bearer sdk-test-token-0002");
    CHECK(!allowed(repeated, "gui", "R"));
    security.credentials.push_back({"gui", "other-test-token-04", Role::Operator});
    CHECK(!allowed(gui, "gui", "R"));
    security.credentials.pop_back();
    CHECK(allowed(gui, "gui", "R"));
    security.credentials.clear();
    CHECK(!allowed(gui, "anonymous", "R"));
}

TEST_CASE(control_server_authorization_rules_match_the_proto_services)
{
    std::set<std::pair<std::string, std::string>> in_proto;
    const auto* file = v1::PingRequest::descriptor()->file();
    CHECK_EQ(file->service_count(), 1); // ControlService: another service needs its rules here
    for (const auto service : {kControlService})
    {
        const auto* descriptor = file->FindServiceByName(std::string(service));
        CHECK(descriptor != nullptr);
        for (int i = 0; i < descriptor->method_count(); ++i)
        {
            const std::string method(descriptor->method(i)->name());
            in_proto.emplace(std::string(service), method);
            if (find_rule(service, method) == nullptr)
            {
                std::fprintf(stderr, "no authorization rule for %s/%s\n", std::string(service).c_str(), method.c_str());
            }
            CHECK(find_rule(service, method) != nullptr);
        }
    }
    std::set<std::pair<std::string, std::string>> in_table;
    for (const auto& rule : rpc_rules())
    {
        CHECK(in_table.emplace(std::string(rule.service), std::string(rule.method)).second); // no rule twice
        CHECK(in_proto.count({std::string(rule.service), std::string(rule.method)}) == 1);
        CHECK(!rule.what.empty());
    }
    CHECK(in_table == in_proto);
    CHECK(find_rule(kControlService, "NoSuchMethod") == nullptr); // refused for everyone
}
