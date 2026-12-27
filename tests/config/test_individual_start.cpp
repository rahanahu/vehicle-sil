// SPDX-License-Identifier: MIT
//
// Unit tests for operation 02 pure config rules: individual config/peer reading, pre-describe
// target eligibility, bus assignment and candidate derivation, ephemeral virtual bus derivation,
// and C-plan scoped participant + bus checks with count-aware --strict pre-existing warning diff.
#include "check_setup.hpp"
#include "launch_test_util.hpp"

#include "vehicle_sil/config/check.hpp"
#include "vehicle_sil/config/config.hpp"
#include "vehicle_sil/config/detail/individual_start.hpp"
#include "vehicle_sil/control/wire.hpp"
#include "vehicle_sil/ecu/executable.hpp"

#include <algorithm>
#include <chrono>
#include <optional>
#include <string>
#include <vector>

using namespace std::chrono_literals;
using namespace vehicle_sil;
using namespace vehicle_sil::config;
using namespace vehicle_sil::config::detail;
using namespace vehicle_sil::config::test::check_setup;

namespace {

constexpr std::uint64_t kOtherName = 0x2222222222222222ULL;

bool has_code(const std::vector<Finding>& findings, std::string_view code,
              std::optional<Severity> severity = std::nullopt)
{
    return std::any_of(findings.begin(), findings.end(), [&](const Finding& f) {
        return f.code == code && (!severity || f.severity == *severity);
    });
}

ParticipantResult make_described(std::string name, std::optional<SimDuration> step,
                                 std::vector<NetworkDescription> desc_buses,
                                 std::vector<std::string> features = {std::string(ecu_executable::kFeatureMapNetwork),
                                                                      std::string(ecu_executable::kFeatureJ1939Node)},
                                 bool with_control = true)
{
    ParticipantResult res;
    res.status = ParticipantStatus::Described;
    ReportedEcu reported;
    reported.vehicle_sil_version = "0.15.0";
    reported.description.name = std::move(name);
    reported.description.step = step;
    reported.description.networks = std::move(desc_buses);
    reported.description.features = std::move(features);
    if (with_control)
    {
        reported.description.control = ControlOffer{"silkit", static_cast<int>(control::wire::kVersion),
                                                    static_cast<int>(control::wire::kRevision), 10ms};
    }
    res.ecu = std::move(reported);
    return res;
}

NetworkConfig make_bus(std::string name, NetworkKind kind, std::size_t line = 1)
{
    NetworkConfig bus;
    bus.name = std::move(name);
    bus.kind = kind;
    bus.line = line;
    bus.valid = true;
    return bus;
}

ParticipantConfig make_row(std::string name, bool enabled = true)
{
    ParticipantConfig p;
    p.name = std::move(name);
    p.command = {"./ecu"};
    p.describe = true;
    p.required = true;
    p.enabled = enabled;
    p.valid = true;
    p.line = 10;
    p.command_line = 11;
    return p;
}

} // namespace

TEST_CASE(peer_start_config_read_without_required_allows_all_standby_and_keeps_errors)
{
    const std::string all_standby = R"(
vehicle_sil_simulation: 3
networks:
  - name: HydraulicCAN
    kind: can
participants:
  - name: Diag
    command: [./diag]
    enabled: false
)";
    const ConfigRead bulk = read_config(all_standby);
    CHECK(has_code(bulk.findings, "no-required-participant", Severity::Error));

    const ConfigRead indiv = read_config_for_individual_start(all_standby);
    CHECK(indiv.config.has_value());
    CHECK(indiv.findings.empty());
    CHECK_EQ(indiv.config->participants.size(), std::size_t{1});
    CHECK(!indiv.config->participants[0].enabled);

    // Invalid keys, bad step_ms, required: false on describe: true ECU, and missing peer YAML
    // remain errors even in read_config_for_individual_start().
    const std::string bad_keys = R"(
vehicle_sil_simulation: 3
networks: []
participants:
  - name: Diag
    command: [./diag]
    enabled: false
    unknown_field: 1
    step_ms: -5
    required: false
)";
    const ConfigRead indiv_bad = read_config_for_individual_start(bad_keys);
    CHECK(has_code(indiv_bad.findings, "unknown-key", Severity::Error));
    CHECK(has_code(indiv_bad.findings, "value", Severity::Error));
    CHECK(has_code(indiv_bad.findings, "not-required-ecu", Severity::Error));

    const std::string missing_peer = R"(
vehicle_sil_simulation: 3
networks: []
participants:
  - peer: missing/diag.yaml
    enabled: false
)";
    const PeerFileReader fail_reader = [](const std::string&, std::string& problem) -> std::optional<PeerDocument> {
        problem = "does not exist";
        return std::nullopt;
    };
    const ConfigRead indiv_missing =
        read_config_for_individual_start(missing_peer, {}, ConfigInputFormat::Yaml, fail_reader);
    CHECK(has_code(indiv_missing.findings, "peer-file", Severity::Error));
}

TEST_CASE(peer_start_config_standalone_peer_checks_reserved_arguments_including_initial_inputs)
{
    struct Case
    {
        std::string extra_args;
        bool expect_ok;
        std::string expected_code;
    };
    const std::vector<Case> cases = {
        {"", true, ""},
        {", --mode, diag", true, ""},
        {", '{{name}}'", true, ""},
        {", --initial-inputs, init.bin", false, "launcher-argument"},
        {", --initial-inputs=init.bin", false, "launcher-argument"},
        {", --autonomous-late-join", false, "launcher-argument"},
        {", --autonomous-late-join=1", false, "launcher-argument"},
        {", --name, Other", false, "launcher-argument"},
        {", --map-network, Bus=CAN0", false, "launcher-argument"},
        {", --j1939-node, Bus=address:0x10", false, "launcher-argument"},
        {", '{registry_uri}'", false, "launcher-argument"},
        {", '{unknown}'", false, "unknown-placeholder"},
    };
    for (const Case& c : cases)
    {
        const std::string peer_yaml =
            "vehicle_sil_peer: 1\nname: Diag\ncommand: [./diag" + c.extra_args + "]\n";
        // Plain read_peer_config keeps describe: false references working.
        const PeerRead bare = read_peer_config(peer_yaml);
        CHECK(bare.peer.has_value());

        // Standalone standard peer read enforces the same Reader::check_arguments as vehicle rows.
        const PeerRead standalone = read_standalone_peer_config(peer_yaml);
        const PeerFileReader reader = [&](const std::string&, std::string&) -> std::optional<PeerDocument> {
            PeerDocument doc;
            doc.file = "diag.yaml";
            doc.text = peer_yaml;
            return doc;
        };
        const ConfigRead via_vehicle = read_config(
            "vehicle_sil_simulation: 3\nnetworks: []\nparticipants:\n  - peer: diag.yaml\n", {},
            ConfigInputFormat::Yaml, reader);
        if (c.expect_ok)
        {
            CHECK(standalone.peer.has_value());
            CHECK(standalone.findings.empty());
            CHECK(via_vehicle.findings.empty());
        }
        else
        {
            CHECK(!standalone.peer.has_value());
            CHECK(has_code(standalone.findings, c.expected_code, Severity::Error));
            CHECK(has_code(via_vehicle.findings, c.expected_code, Severity::Error));
            // Command key is on line 3 in peer_yaml.
            CHECK(standalone.findings.front().line == std::size_t{3});
        }
    }

    // Materialized standalone participant carries PeerDocument provenance and cwd.
    const PeerRead ok_peer = read_standalone_peer_config("vehicle_sil_peer: 1\nname: Diag\ncommand: [./diag]\n");
    CHECK(ok_peer.peer.has_value());
    PeerDocument doc;
    doc.file = "tools/diag.yaml";
    doc.resolved_path = "/abs/tools/diag.yaml";
    doc.base_dir = "/abs/tools";
    const ParticipantConfig p = make_standalone_participant(*ok_peer.peer, doc);
    CHECK(p.name == "Diag");
    CHECK(p.describe && !p.required && p.valid && !p.manual && p.role == ParticipantRole::Ecu);
    CHECK(p.peer_resolved_path == doc.resolved_path);
    CHECK(p.base_dir == doc.base_dir);
}

TEST_CASE(peer_start_config_pre_describe_eligibility_and_origin_guards)
{
    SimulationConfig vehicle;
    vehicle.networks = {make_bus("HydraulicCAN", NetworkKind::Can)};
    vehicle.participants.push_back(make_row("StandbyDiag", /*enabled=*/false));
    ParticipantConfig excluded = make_row("VariantOut", /*enabled=*/false);
    excluded.left_out_by_variant = true;
    vehicle.participants.push_back(excluded);
    ParticipantConfig manual_row = make_row("ManualEcu", /*enabled=*/false);
    manual_row.manual = true;
    vehicle.participants.push_back(manual_row);
    ParticipantConfig nodesc = make_row("RawTool", /*enabled=*/false);
    nodesc.describe = false;
    vehicle.participants.push_back(nodesc);
    ParticipantConfig bridge_row = make_row("CanBridge", /*enabled=*/false);
    bridge_row.role = ParticipantRole::Bridge;
    vehicle.participants.push_back(bridge_row);
    ParticipantConfig test_row = make_row("Spy", /*enabled=*/false);
    test_row.role = ParticipantRole::Test;
    vehicle.participants.push_back(test_row);

    IndividualStartContext ctx;
    ctx.vehicle_config = &vehicle;
    ctx.launcher_version = "0.15.0";

    // Standby registered ECU and role: test are eligible.
    CHECK(check_individual_target_eligibility(ctx, IndividualStartTarget{"StandbyDiag"}).ok());
    CHECK(check_individual_target_eligibility(ctx, IndividualStartTarget{"Spy"}).ok());

    // Excluded, manual, describe: false, bridge, unknown are rejected before describe.
    CHECK(has_code(check_individual_target_eligibility(ctx, IndividualStartTarget{"VariantOut"}).findings,
                   "variant-excluded", Severity::Error));
    CHECK(has_code(check_individual_target_eligibility(ctx, IndividualStartTarget{"ManualEcu"}).findings,
                   "ineligible-peer", Severity::Error));
    CHECK(has_code(check_individual_target_eligibility(ctx, IndividualStartTarget{"RawTool"}).findings,
                   "ineligible-peer", Severity::Error));
    CHECK(has_code(check_individual_target_eligibility(ctx, IndividualStartTarget{"CanBridge"}).findings,
                   "ineligible-peer", Severity::Error));
    CHECK(has_code(check_individual_target_eligibility(ctx, IndividualStartTarget{"NoSuch"}).findings,
                   "unknown-participant", Severity::Error));

    // Unregistered peer cannot shadow any registered name (even standby or variant-excluded).
    const ParticipantConfig unreg_shadow = make_row("VariantOut", true);
    CHECK(has_code(check_individual_target_eligibility(
                       ctx, IndividualStartTarget{"VariantOut", &unreg_shadow, "/abs/a/peer.yaml"})
                       .findings,
                   "name-conflict", Severity::Error));

    // Same-Run unregistered origin verification: different path rejected, same path allowed when not occupied.
    const ParticipantConfig unreg = make_row("ExtDiag", true);
    const std::vector<UnregisteredPeerOrigin> history = {{"ExtDiag", "/abs/a/diag.yaml"}};
    ctx.has_run = true;
    ctx.unregistered_history = history;
    CHECK(has_code(check_individual_target_eligibility(
                       ctx, IndividualStartTarget{"ExtDiag", &unreg, "/abs/b/diag.yaml"})
                       .findings,
                   "origin-mismatch", Severity::Error));
    CHECK(check_individual_target_eligibility(ctx, IndividualStartTarget{"ExtDiag", &unreg, "/abs/a/diag.yaml"}).ok());

    // Active occupant blocks duplicate name; clearing occupant recovers.
    const std::vector<ActiveOccupant> active = {
        ActiveOccupant{unreg, make_described("ExtDiag", 10ms, {NetworkDescription{"HydraulicCAN", NetworkUse::Raw, {}}})}};
    ctx.occupants = active;
    CHECK(has_code(check_individual_target_eligibility(
                       ctx, IndividualStartTarget{"ExtDiag", &unreg, "/abs/a/diag.yaml"})
                       .findings,
                   "name-conflict", Severity::Error));
    ctx.occupants = {};

    // Run-level blockers: fixed scenario, running scenario, external/fixed registry, faults.
    {
        IndividualStartContext blocked = ctx;
        blocked.has_fixed_scenario = true;
        CHECK(has_code(check_individual_target_eligibility(blocked, IndividualStartTarget{"StandbyDiag"}).findings,
                       "run-not-eligible", Severity::Error));
    }
    {
        IndividualStartContext blocked = ctx;
        blocked.scenario_running = true;
        CHECK(has_code(check_individual_target_eligibility(blocked, IndividualStartTarget{"StandbyDiag"}).findings,
                       "scenario-running", Severity::Error));
    }
    {
        IndividualStartContext blocked = ctx;
        blocked.has_external_registry = true;
        CHECK(has_code(check_individual_target_eligibility(blocked, IndividualStartTarget{"StandbyDiag"}).findings,
                       "external-registry", Severity::Error));
    }
    {
        SimulationConfig with_reg = vehicle;
        with_reg.registry_uri = "silkit://127.0.0.1:8500";
        IndividualStartContext blocked = ctx;
        blocked.vehicle_config = &with_reg;
        CHECK(has_code(check_individual_target_eligibility(blocked, IndividualStartTarget{"StandbyDiag"}).findings,
                       "external-registry", Severity::Error));
    }
    {
        IndividualStartContext blocked = ctx;
        blocked.has_faults = true;
        CHECK(has_code(check_individual_target_eligibility(blocked, IndividualStartTarget{"StandbyDiag"}).findings,
                       "faults-unsupported", Severity::Error));
    }
    {
        SimulationConfig with_fault = vehicle;
        with_fault.faults.push_back(CanFaultConfig{"HydraulicCAN", "StandbyDiag", std::nullopt, CanFaultDirection::Both, 0, 100, 1});
        IndividualStartContext blocked = ctx;
        blocked.vehicle_config = &with_fault;
        CHECK(has_code(check_individual_target_eligibility(blocked, IndividualStartTarget{"StandbyDiag"}).findings,
                       "faults-unsupported", Severity::Error));
    }
}

TEST_CASE(peer_start_config_standalone_empty_vehicle_and_zero_occupant_run)
{
    const ParticipantConfig diag = make_row("Diag", true);
    IndividualStartContext standalone_ctx;
    standalone_ctx.launcher_version = "0.15.0";

    // 1. Standalone 0-port -> Ready with empty buses.
    {
        const auto ev = evaluate_individual_start(
            standalone_ctx, IndividualStartTarget{"Diag", &diag}, diag, /*is_registered=*/false,
            make_described("Diag", 10ms, {}));
        CHECK(ev.ready());
        CHECK(ev.effective_buses.empty());
        CHECK(ev.resolved_assignments.empty());
    }

    // 2. Standalone raw CAN + J1939 sharing same port name -> 1 ephemeral CAN bus, single-participant is Note.
    {
        const auto ev = evaluate_individual_start(
            standalone_ctx, IndividualStartTarget{"Diag", &diag}, diag, /*is_registered=*/false,
            make_described("Diag", 10ms,
                           {NetworkDescription{"CAN0", NetworkUse::Raw, {}},
                            on_j1939("CAN0", {node(0x28, kEngineName)})}));
        CHECK(ev.ready());
        CHECK_EQ(ev.effective_buses.size(), std::size_t{1});
        CHECK(ev.effective_buses[0].name == "CAN0" && ev.effective_buses[0].kind == NetworkKind::Can);
        CHECK_EQ(ev.resolved_assignments.size(), std::size_t{1});
        CHECK(has_code(ev.findings, "single-participant", Severity::Note));
        CHECK(!has_code(ev.findings, "single-participant", Severity::Warning));
    }

    // 3. Standalone LIN slave alone -> lin-no-master Error is preserved.
    {
        const auto ev = evaluate_individual_start(
            standalone_ctx, IndividualStartTarget{"Diag", &diag}, diag, /*is_registered=*/false,
            make_described("Diag", 10ms, {NetworkDescription{"BodyLIN", NetworkUse::LinSlave, {}}}));
        CHECK(ev.status == IndividualStartStatus::Rejected);
        CHECK(has_code(ev.findings, "lin-no-master", Severity::Error));
    }

    // 4. Empty vehicle selected (0 buses) -> 1-port ECU rejected (no ephemeral bus created).
    {
        SimulationConfig empty_vehicle;
        empty_vehicle.participants.push_back(make_row("Diag", false));
        IndividualStartContext ctx;
        ctx.vehicle_config = &empty_vehicle;
        ctx.launcher_version = "0.15.0";
        const auto ev = evaluate_individual_start(
            ctx, IndividualStartTarget{"Diag"}, empty_vehicle.participants[0], /*is_registered=*/true,
            make_described("Diag", 10ms, {NetworkDescription{"CAN0", NetworkUse::Raw, {}}}));
        CHECK(ev.status == IndividualStartStatus::Rejected);
        CHECK(has_code(ev.findings, "no-compatible-bus", Severity::Error));
    }

    // 5. 0-occupant existing Run -> strictly uses the Run's fixed bus table.
    {
        SimulationConfig run_vehicle;
        run_vehicle.networks = {make_bus("HydraulicCAN", NetworkKind::Can)};
        IndividualStartContext ctx;
        ctx.vehicle_config = &run_vehicle;
        ctx.has_run = true;
        ctx.launcher_version = "0.15.0";

        const auto can_ev = evaluate_individual_start(
            ctx, IndividualStartTarget{"Diag", &diag}, diag, /*is_registered=*/false,
            make_described("Diag", 10ms, {NetworkDescription{"CAN0", NetworkUse::Raw, {}}}));
        CHECK(can_ev.ready());
        CHECK((can_ev.resolved_assignments == std::vector<BusAssignment>{{"CAN0", "HydraulicCAN"}}));

        const auto lin_ev = evaluate_individual_start(
            ctx, IndividualStartTarget{"Diag", &diag}, diag, /*is_registered=*/false,
            make_described("Diag", 10ms, {NetworkDescription{"BodyLIN", NetworkUse::LinMaster, {}}}));
        CHECK(lin_ev.status == IndividualStartStatus::Rejected);
        CHECK(has_code(lin_ev.findings, "no-compatible-bus", Severity::Error));
    }
}

TEST_CASE(peer_start_config_bus_assignment_x_y_explicit_multiport_and_external)
{
    SimulationConfig y_vehicle;
    NetworkConfig hydraulic = make_bus("HydraulicCAN", NetworkKind::Can, 3);
    hydraulic.external = NetworkExternal{4, 500000u, {}, false}; // external metadata alone must not block pure SIL
    NetworkConfig service = make_bus("ServiceCAN", NetworkKind::Can, 5);
    y_vehicle.networks = {hydraulic, service};
    ParticipantConfig diag_saved = make_row("Diag", /*enabled=*/false);
    diag_saved.network_names = {NetworkName{"ServiceCAN", "CAN0", 20}};
    y_vehicle.participants.push_back(diag_saved);

    IndividualStartContext ctx;
    ctx.vehicle_config = &y_vehicle;
    ctx.launcher_version = "0.15.0";

    const ParticipantResult diag_desc =
        make_described("Diag", 10ms, {NetworkDescription{"CAN0", NetworkUse::Raw, {}}});

    // Saved wiring fixes ServiceCAN automatically.
    {
        const auto ev = evaluate_individual_start(ctx, IndividualStartTarget{"Diag"}, diag_saved, true, diag_desc);
        CHECK(ev.ready());
        CHECK((ev.resolved_assignments == std::vector<BusAssignment>{{"CAN0", "ServiceCAN"}}));
        CHECK((map_network_arguments(*ev.effective_participant) ==
               std::vector<std::string>{"--map-network", "ServiceCAN=CAN0"}));
    }

    // Conflicting explicit request against saved wiring -> Rejected, no fallback.
    {
        IndividualStartTarget req{"Diag"};
        req.explicit_assignments = {{"CAN0", "HydraulicCAN"}};
        const auto ev = evaluate_individual_start(ctx, req, diag_saved, true, diag_desc);
        CHECK(ev.status == IndividualStartStatus::Rejected);
        CHECK(has_code(ev.findings, "mapping-conflict", Severity::Error));
    }

    // Equal-name cancellation removes saved rename -> 2 CAN buses -> SelectionRequired.
    {
        ParticipantConfig diag_cancelled = diag_saved;
        diag_cancelled.network_names = {NetworkName{"ServiceCAN", "ServiceCAN", 25}};
        const auto ev = evaluate_individual_start(ctx, IndividualStartTarget{"Diag"}, diag_cancelled, true, diag_desc);
        CHECK(ev.status == IndividualStartStatus::SelectionRequired);
        CHECK_EQ(ev.pending_choices.size(), std::size_t{1});
        CHECK(ev.pending_choices[0].executable_port == "CAN0");
        CHECK((ev.pending_choices[0].candidate_buses == std::vector<std::string>{"HydraulicCAN", "ServiceCAN"}));

        // Re-requesting with explicit HydraulicCAN (which has external.bitrate metadata) succeeds in pure SIL.
        IndividualStartTarget req{"Diag"};
        req.explicit_assignments = {{"CAN0", "HydraulicCAN"}};
        const auto ok = evaluate_individual_start(ctx, req, diag_cancelled, true, diag_desc);
        CHECK(ok.ready());
        CHECK((ok.resolved_assignments == std::vector<BusAssignment>{{"CAN0", "HydraulicCAN"}}));
    }

    // Actively connected external bus (`outside` non-empty) disqualifies the Run from pure SIL
    // individual Start (matching runner's autonomous_batch_start / design §3), even if another
    // virtual bus exists; clearing `outside` recovers cleanly.
    {
        const std::vector<std::string> outside = {"HydraulicCAN"};
        IndividualStartContext out_ctx = ctx;
        out_ctx.outside = outside;
        ParticipantConfig diag_unmapped = make_row("Diag", false);
        CHECK(has_code(check_individual_target_eligibility(out_ctx, IndividualStartTarget{"Diag"}).findings,
                       "external-bus-connected", Severity::Error));
        const auto ev = evaluate_individual_start(out_ctx, IndividualStartTarget{"Diag"}, diag_unmapped, true, diag_desc);
        CHECK(ev.status == IndividualStartStatus::Rejected);
        CHECK(has_code(ev.findings, "external-bus-connected", Severity::Error));

        IndividualStartTarget req{"Diag"};
        req.explicit_assignments = {{"CAN0", "ServiceCAN"}};
        const auto bad = evaluate_individual_start(out_ctx, req, diag_unmapped, true, diag_desc);
        CHECK(bad.status == IndividualStartStatus::Rejected);
        CHECK(has_code(bad.findings, "external-bus-connected", Severity::Error));
    }

    // Unregistered same-name does NOT auto-select among multiple buses; registered same-name DOES;
    // registered same-name kind mismatch is rejected without auto-rescue.
    {
        SimulationConfig same_name_vehicle;
        same_name_vehicle.networks = {make_bus("CAN0", NetworkKind::Can, 1), make_bus("ServiceCAN", NetworkKind::Can, 2)};
        IndividualStartContext sn_ctx;
        sn_ctx.vehicle_config = &same_name_vehicle;
        sn_ctx.launcher_version = "0.15.0";
        const ParticipantConfig diag = make_row("Diag", false);

        const auto unreg_ev = evaluate_individual_start(
            sn_ctx, IndividualStartTarget{"Diag", &diag}, diag, /*is_registered=*/false, diag_desc);
        CHECK(unreg_ev.status == IndividualStartStatus::SelectionRequired);

        const auto reg_ev = evaluate_individual_start(
            sn_ctx, IndividualStartTarget{"Diag"}, diag, /*is_registered=*/true, diag_desc);
        CHECK(reg_ev.ready());
        CHECK((reg_ev.resolved_assignments == std::vector<BusAssignment>{{"CAN0", "CAN0"}}));

        SimulationConfig mismatch_vehicle;
        mismatch_vehicle.networks = {make_bus("CAN0", NetworkKind::Lin, 1), make_bus("ServiceCAN", NetworkKind::Can, 2)};
        sn_ctx.vehicle_config = &mismatch_vehicle;
        const auto bad_kind = evaluate_individual_start(
            sn_ctx, IndividualStartTarget{"Diag"}, diag, /*is_registered=*/true, diag_desc);
        CHECK(bad_kind.status == IndividualStartStatus::Rejected);
        CHECK(has_code(bad_kind.findings, "kind-mismatch", Severity::Error));
    }

    // Multi-port: 2 ports on 2 buses -> SelectionRequired; fixing 1 resolves the other uniquely;
    // 3 ports on 2 buses -> insufficient-distinct-buses (never SelectionRequired).
    {
        const ParticipantConfig multi = make_row("Multi", false);
        const ParticipantResult two_ports =
            make_described("Multi", 10ms,
                           {NetworkDescription{"P1", NetworkUse::Raw, {}},
                            NetworkDescription{"P2", NetworkUse::Raw, {}}});
        const auto choose = evaluate_individual_start(ctx, IndividualStartTarget{"Multi", &multi}, multi, false, two_ports);
        CHECK(choose.status == IndividualStartStatus::SelectionRequired);
        CHECK_EQ(choose.pending_choices.size(), std::size_t{2});

        IndividualStartTarget fix_one{"Multi", &multi};
        fix_one.explicit_assignments = {{"P1", "HydraulicCAN"}};
        const auto resolved = evaluate_individual_start(ctx, fix_one, multi, false, two_ports);
        CHECK(resolved.ready());
        CHECK(resolved.resolved_assignments ==
              (std::vector<BusAssignment>{{"P1", "HydraulicCAN"}, {"P2", "ServiceCAN"}}));

        const ParticipantResult three_ports =
            make_described("Multi", 10ms,
                           {NetworkDescription{"P1", NetworkUse::Raw, {}},
                            NetworkDescription{"P2", NetworkUse::Raw, {}},
                            NetworkDescription{"P3", NetworkUse::Raw, {}}});
        const auto insuf = evaluate_individual_start(ctx, IndividualStartTarget{"Multi", &multi}, multi, false, three_ports);
        CHECK(insuf.status == IndividualStartStatus::Rejected);
        CHECK(has_code(insuf.findings, "insufficient-distinct-buses", Severity::Error));

        // Duplicate port and merge collision in explicit vector are rejected before map conversion.
        IndividualStartTarget dup{"Multi", &multi};
        dup.explicit_assignments = {{"P1", "HydraulicCAN"}, {"P1", "ServiceCAN"}};
        CHECK(has_code(evaluate_individual_start(ctx, dup, multi, false, two_ports).findings,
                       "duplicate-port-assignment", Severity::Error));

        IndividualStartTarget merge{"Multi", &multi};
        merge.explicit_assignments = {{"P1", "HydraulicCAN"}, {"P2", "HydraulicCAN"}};
        CHECK(has_code(evaluate_individual_start(ctx, merge, multi, false, two_ports).findings,
                       "bus-assignment-collision", Severity::Error));
    }

    // Executable without map-network cannot be renamed.
    {
        const ParticipantConfig old_ecu = make_row("OldEcu", false);
        const ParticipantResult no_map =
            make_described("OldEcu", 10ms, {NetworkDescription{"CAN0", NetworkUse::Raw, {}}}, /*features=*/{});
        const auto ev = evaluate_individual_start(ctx, IndividualStartTarget{"OldEcu", &old_ecu}, old_ecu, false, no_map);
        CHECK(ev.status == IndividualStartStatus::Rejected);
        CHECK(has_code(ev.findings, "no-compatible-bus", Severity::Error));

        IndividualStartTarget req{"OldEcu", &old_ecu};
        req.explicit_assignments = {{"CAN0", "HydraulicCAN"}};
        CHECK(has_code(evaluate_individual_start(ctx, req, old_ecu, false, no_map).findings,
                       "network-map-unsupported", Severity::Error));
    }

    // Same port name with two different kinds -> port-kind-conflict.
    {
        const ParticipantConfig weird = make_row("Weird", false);
        const ParticipantResult conflict =
            make_described("Weird", 10ms,
                           {NetworkDescription{"BusX", NetworkUse::Raw, {}},
                            NetworkDescription{"BusX", NetworkUse::LinMaster, {}}});
        CHECK(has_code(evaluate_individual_start(ctx, IndividualStartTarget{"Weird", &weird}, weird, false, conflict).findings,
                       "port-kind-conflict", Severity::Error));
    }

    // Invalid executable logical port names (empty "" or embedded NUL "CAN0\0Z") are rejected
    // both with a vehicle bus table and standalone; valid leading-hyphen port "-X" stays allowed.
    {
        const ParticipantConfig peer = make_row("PortCheck", false);
        const std::string nul_port = std::string("CAN0\0Z", 6);
        for (const std::string& bad_port : {std::string{}, nul_port})
        {
            const ParticipantResult bad_desc =
                make_described("PortCheck", 10ms, {NetworkDescription{bad_port, NetworkUse::Raw, {}}});
            const auto veh_res =
                evaluate_individual_start(ctx, IndividualStartTarget{"PortCheck", &peer}, peer, false, bad_desc);
            CHECK(veh_res.status == IndividualStartStatus::Rejected);
            CHECK(has_code(veh_res.findings, "value", Severity::Error));

            IndividualStartContext standalone;
            standalone.launcher_version = "0.15.0";
            const auto solo_res =
                evaluate_individual_start(standalone, IndividualStartTarget{"PortCheck", &peer}, peer, false, bad_desc);
            CHECK(solo_res.status == IndividualStartStatus::Rejected);
            CHECK(has_code(solo_res.findings, "value", Severity::Error));
        }
    }

    // Uncompletable bus candidates pruning: ports {-X, P, Q} vs buses {-X, A, B}.
    // P and Q cannot use --map-network -X=..., so -X -> -X is forced and only {A, B} are offered for P and Q.
    {
        SimulationConfig hyphen_veh;
        hyphen_veh.networks = {make_bus("-X", NetworkKind::Can, 1), make_bus("A", NetworkKind::Can, 2),
                               make_bus("B", NetworkKind::Can, 3)};
        IndividualStartContext h_ctx;
        h_ctx.vehicle_config = &hyphen_veh;
        h_ctx.launcher_version = "0.15.0";

        const ParticipantConfig peer = make_row("Diag", false);
        const ParticipantResult three = make_described(
            "Diag", 10ms,
            {NetworkDescription{"-X", NetworkUse::Raw, {}}, NetworkDescription{"P", NetworkUse::Raw, {}},
             NetworkDescription{"Q", NetworkUse::Raw, {}}});

        const auto sel = evaluate_individual_start(h_ctx, IndividualStartTarget{"Diag", &peer}, peer, false, three);
        CHECK(sel.status == IndividualStartStatus::SelectionRequired);
        CHECK((sel.resolved_assignments == std::vector<BusAssignment>{{"-X", "-X"}}));
        CHECK_EQ(sel.pending_choices.size(), std::size_t{2});
        CHECK(sel.pending_choices[0].executable_port == "P");
        CHECK((sel.pending_choices[0].candidate_buses == std::vector<std::string>{"A", "B"}));
        CHECK(sel.pending_choices[1].executable_port == "Q");
        CHECK((sel.pending_choices[1].candidate_buses == std::vector<std::string>{"A", "B"}));

        // Explicitly choosing dead-end -X -> A is rejected with insufficient-distinct-buses.
        IndividualStartTarget dead{"Diag", &peer};
        dead.explicit_assignments = {{"-X", "A"}};
        const auto bad = evaluate_individual_start(h_ctx, dead, peer, false, three);
        CHECK(bad.status == IndividualStartStatus::Rejected);
        CHECK(has_code(bad.findings, "insufficient-distinct-buses", Severity::Error));

        // Choosing P -> A (with or without -X -> -X) uniquely resolves Q -> B and succeeds.
        for (const std::vector<BusAssignment>& picks : {std::vector<BusAssignment>{{"P", "A"}},
                                                        std::vector<BusAssignment>{{"-X", "-X"}, {"P", "A"}}})
        {
            IndividualStartTarget ok_req{"Diag", &peer};
            ok_req.explicit_assignments = picks;
            const auto ok = evaluate_individual_start(h_ctx, ok_req, peer, false, three);
            CHECK(ok.ready());
            CHECK((ok.resolved_assignments == std::vector<BusAssignment>{{"-X", "-X"}, {"P", "A"}, {"Q", "B"}}));
        }

        // Hall-subset unsatisfiable (3 ports, 3 buses, but two ports can only take non-renamable -X -> impossible).
        SimulationConfig hall_veh;
        hall_veh.networks = {make_bus("-X", NetworkKind::Can, 1), make_bus("A", NetworkKind::Can, 2),
                             make_bus("B", NetworkKind::Can, 3)};
        IndividualStartContext hall_ctx;
        hall_ctx.vehicle_config = &hall_veh;
        hall_ctx.launcher_version = "0.15.0";
        const ParticipantResult no_map_hall = make_described(
            "Diag", 10ms,
            {NetworkDescription{"-X", NetworkUse::Raw, {}}, NetworkDescription{"P", NetworkUse::Raw, {}},
             NetworkDescription{"Q", NetworkUse::Raw, {}}},
            /*features=*/{});
        const auto hall_bad =
            evaluate_individual_start(hall_ctx, IndividualStartTarget{"Diag", &peer}, peer, false, no_map_hall);
        CHECK(hall_bad.status == IndividualStartStatus::Rejected);
    }
}

TEST_CASE(peer_start_config_scoped_c_plan_conflicts_occupancy_and_strict_warning_diff)
{
    SimulationConfig vehicle;
    vehicle.networks = {make_bus("BusA", NetworkKind::Can, 1), make_bus("BusB", NetworkKind::Can, 2),
                        make_bus("Eth1", NetworkKind::Ethernet, 3), make_bus("Lin1", NetworkKind::Lin, 4)};

    // Active occupant A uses both BusA (J1939 addr 0x10, non-AAC) and BusB, and has an unrelated
    // variable mapping that would fail if check_participant() were wrongly called on A.
    ParticipantConfig occ_a = make_row("A", true);
    occ_a.variables.push_back(control::VariableMapping{"missing_var", "nonexistent_in_a", {}});
    occ_a.variable_lines.push_back(99);
    const ParticipantResult occ_a_res = make_described(
        "A", 10ms,
        {on_j1939("BusA", {node(0x10, kEngineName)}), on_j1939("BusB", {node(0x20, kEngineName)})});

    const ParticipantConfig target_d = make_row("D", false);

    // 1. D on BusA at conflicting J1939 address 0x10 -> address-conflict, zero findings from A's variables or BusB.
    {
        const std::vector<ActiveOccupant> occs = {ActiveOccupant{occ_a, occ_a_res}};
        IndividualStartContext ctx;
        ctx.vehicle_config = &vehicle;
        ctx.has_run = true;
        ctx.occupants = occs;
        ctx.launcher_version = "0.15.0";

        IndividualStartTarget req{"D", &target_d};
        req.explicit_assignments = {{"CAN0", "BusA"}};
        const ParticipantResult d_conflict =
            make_described("D", 10ms, {on_j1939("CAN0", {node(0x10, kOtherName)})});
        const auto bad = evaluate_individual_start(ctx, req, target_d, false, d_conflict);
        CHECK(bad.status == IndividualStartStatus::Rejected);
        CHECK(has_code(bad.findings, "address-conflict", Severity::Error));
        CHECK(!has_code(bad.findings, "variable-map-unknown"));
        CHECK(std::none_of(bad.findings.begin(), bad.findings.end(),
                           [](const Finding& f) { return f.network == "BusB"; }));

        // Resolving conflict to address 0x30 succeeds.
        const ParticipantResult d_clean =
            make_described("D", 10ms, {on_j1939("CAN0", {node(0x30, kOtherName)})});
        const auto ok = evaluate_individual_start(ctx, req, target_d, false, d_clean);
        CHECK(ok.ready());
    }

    // 2. Ethernet duplicate MAC on Eth1 rejected.
    {
        const eth::MacAddress dup_mac{{0x02, 0x00, 0x00, 0x00, 0x00, 0x01}};
        const std::vector<ActiveOccupant> occs = {ActiveOccupant{
            make_row("EthA", true),
            make_described("EthA", 10ms, {NetworkDescription{"Eth1", NetworkUse::Ethernet, {}, dup_mac}})}};
        IndividualStartContext ctx;
        ctx.vehicle_config = &vehicle;
        ctx.has_run = true;
        ctx.occupants = occs;
        ctx.launcher_version = "0.15.0";
        const auto bad = evaluate_individual_start(
            ctx, IndividualStartTarget{"D", &target_d}, target_d, false,
            make_described("D", 10ms, {NetworkDescription{"Eth1", NetworkUse::Ethernet, {}, dup_mac}}));
        CHECK(bad.status == IndividualStartStatus::Rejected);
        CHECK(has_code(bad.findings, "ethernet-duplicate-mac", Severity::Error));
    }

    // 3. Unknown occupancy (active peer without verified description) -> occupancy-unknown Error.
    {
        ParticipantResult unverified;
        unverified.status = ParticipantStatus::NotChecked;
        const std::vector<ActiveOccupant> occs = {ActiveOccupant{make_row("Mystery", true), unverified}};
        IndividualStartContext ctx;
        ctx.vehicle_config = &vehicle;
        ctx.has_run = true;
        ctx.occupants = occs;
        ctx.launcher_version = "0.15.0";
        IndividualStartTarget req{"D", &target_d};
        req.explicit_assignments = {{"CAN0", "BusA"}};
        const auto bad = evaluate_individual_start(
            ctx, req, target_d, false, make_described("D", 10ms, {NetworkDescription{"CAN0", NetworkUse::Raw, {}}}));
        CHECK(bad.status == IndividualStartStatus::Rejected);
        CHECK(has_code(bad.findings, "occupancy-unknown", Severity::Error));
    }

    // 3b. Swapped ActiveOccupant row vs ParticipantResult (A paired with B's description and
    //     vice versa) is rejected as occupancy-unknown instead of silently missing J1939 conflicts.
    {
        ParticipantConfig row_a = make_row("A", true);
        row_a.network_names = {NetworkName{"BusA", "CAN0", 1}};
        ParticipantConfig row_b = make_row("B", true);
        row_b.network_names = {NetworkName{"BusB", "CAN0", 1}};
        const ParticipantResult res_a =
            make_described("A", 10ms, {on_j1939("CAN0", {node(0x10, kEngineName)})});
        const ParticipantResult res_b =
            make_described("B", 10ms, {on_j1939("CAN0", {node(0x20, kOtherName)})});

        const std::vector<ActiveOccupant> swapped = {ActiveOccupant{row_a, res_b}, ActiveOccupant{row_b, res_a}};
        IndividualStartContext ctx;
        ctx.vehicle_config = &vehicle;
        ctx.has_run = true;
        ctx.occupants = swapped;
        ctx.launcher_version = "0.15.0";
        IndividualStartTarget req{"D", &target_d};
        req.explicit_assignments = {{"CAN0", "BusA"}};
        const ParticipantResult d_conflict =
            make_described("D", 10ms, {on_j1939("CAN0", {node(0x10, 0x3333333333333333ULL)})});
        const auto bad = evaluate_individual_start(ctx, req, target_d, false, d_conflict);
        CHECK(bad.status == IndividualStartStatus::Rejected);
        CHECK(has_code(bad.findings, "occupancy-unknown", Severity::Error));

        // Restoring matched pairs catches the real J1939 address conflict on BusA.
        const std::vector<ActiveOccupant> matched = {ActiveOccupant{row_a, res_a}, ActiveOccupant{row_b, res_b}};
        ctx.occupants = matched;
        const auto real_conflict = evaluate_individual_start(ctx, req, target_d, false, d_conflict);
        CHECK(real_conflict.status == IndividualStartStatus::Rejected);
        CHECK(has_code(real_conflict.findings, "address-conflict", Severity::Error));
    }

    // 4. Real-time target and missing initial-inputs feature rejected.
    {
        IndividualStartContext ctx;
        ctx.vehicle_config = &vehicle;
        ctx.launcher_version = "0.15.0";
        CHECK(has_code(evaluate_individual_start(
                           ctx, IndividualStartTarget{"D", &target_d}, target_d, false,
                           make_described("D", std::nullopt, {}))
                           .findings,
                       "realtime-participant", Severity::Error));

        IndividualStartTarget with_inputs{"D", &target_d};
        with_inputs.has_initial_inputs = true;
        CHECK(has_code(evaluate_individual_start(
                           ctx, with_inputs, target_d, false,
                           make_described("D", 10ms, {}, {std::string(ecu_executable::kFeatureMapNetwork)}))
                           .findings,
                       "initial-inputs-unsupported", Severity::Error));
        CHECK(evaluate_individual_start(
                  ctx, with_inputs, target_d, false,
                  make_described("D", 10ms, {},
                                 {std::string(ecu_executable::kFeatureMapNetwork),
                                  std::string(ecu_executable::kFeatureInitialInputs)}))
                  .ready());

        // Older binary lacking "autonomous-late-join" is rejected pre-spawn with feature-unsupported.
        IndividualStartTarget with_late_join{"D", &target_d};
        with_late_join.required_features = {std::string(ecu_executable::kFeatureAutonomousLateJoin)};
        CHECK(has_code(evaluate_individual_start(
                           ctx, with_late_join, target_d, false,
                           make_described("D", 10ms, {},
                                          {std::string(ecu_executable::kFeatureMapNetwork),
                                           std::string(ecu_executable::kFeatureAutonomousBatchStart)}))
                           .findings,
                       "feature-unsupported", Severity::Error));
        CHECK(evaluate_individual_start(
                  ctx, with_late_join, target_d, false,
                  make_described("D", 10ms, {},
                                 {std::string(ecu_executable::kFeatureMapNetwork),
                                  std::string(ecu_executable::kFeatureAutonomousBatchStart),
                                  std::string(ecu_executable::kFeatureAutonomousLateJoin)}))
                  .ready());
    }

    // 5. --strict pre-existing warning diff with multiplicity:
    //    (a) Existing A and B already share J1939 address 0x10 (both AAC -> address-shared Warning).
    //        Adding D at address 0x00 shifts conflict_fix's suggested free address from 0x00 to 0x01,
    //        yet the factual warning is unchanged -> subtracted -> Ready under strict!
    //        Adding D also at 0x10 (AAC) changes the warning participants -> NOT subtracted -> Rejected!
    {
        const std::vector<ActiveOccupant> occs = {
            ActiveOccupant{make_row("A", true),
                           make_described("A", 10ms, {on_j1939("BusA", {node(0x10, kEngineName | kArbitraryBit)})})},
            ActiveOccupant{make_row("B", true),
                           make_described("B", 10ms, {on_j1939("BusA", {node(0x10, kOtherName | kArbitraryBit)})})},
        };
        IndividualStartContext ctx;
        ctx.vehicle_config = &vehicle;
        ctx.has_run = true;
        ctx.occupants = occs;
        ctx.strict = true;
        ctx.launcher_version = "0.15.0";

        IndividualStartTarget req{"D", &target_d};
        req.explicit_assignments = {{"CAN0", "BusA"}};

        const auto ok_at_zero = evaluate_individual_start(
            ctx, req, target_d, false,
            make_described("D", 10ms, {on_j1939("CAN0", {node(0x00, 0x3333333333333333ULL | kArbitraryBit)})}));
        CHECK(ok_at_zero.ready());
        CHECK(!has_code(ok_at_zero.findings, "address-shared"));

        const auto bad_same_addr = evaluate_individual_start(
            ctx, req, target_d, false,
            make_described("D", 10ms, {on_j1939("CAN0", {node(0x10, 0x3333333333333333ULL | kArbitraryBit)})}));
        CHECK(bad_same_addr.status == IndividualStartStatus::Rejected);
        CHECK(has_code(bad_same_addr.findings, "address-shared", Severity::Warning));
    }

    //    (a2) Tricky valid bus name containing "; to do it in this file, " must never fool
    //         --strict pre-existing warning subtraction when AAC nodes at 0x10 grow 2 -> 3.
    {
        const std::string tricky_bus = "BusA; to do it in this file, test";
        SimulationConfig tricky_veh;
        tricky_veh.networks = {make_bus(tricky_bus, NetworkKind::Can, 1)};
        const std::vector<ActiveOccupant> occs = {
            ActiveOccupant{make_row("A", true),
                           make_described("A", 10ms, {on_j1939(tricky_bus, {node(0x10, kEngineName | kArbitraryBit)})})},
            ActiveOccupant{make_row("B", true),
                           make_described("B", 10ms, {on_j1939(tricky_bus, {node(0x10, kOtherName | kArbitraryBit)})})},
        };
        IndividualStartContext ctx;
        ctx.vehicle_config = &tricky_veh;
        ctx.has_run = true;
        ctx.occupants = occs;
        ctx.strict = true;
        ctx.launcher_version = "0.15.0";
        IndividualStartTarget req{"D", &target_d};
        req.explicit_assignments = {{"CAN0", tricky_bus}};

        const auto bad_3 = evaluate_individual_start(
            ctx, req, target_d, false,
            make_described("D", 10ms, {on_j1939("CAN0", {node(0x10, 0x3333333333333333ULL | kArbitraryBit)})}));
        CHECK(bad_3.status == IndividualStartStatus::Rejected);
        CHECK(has_code(bad_3.findings, "address-shared", Severity::Warning));

        const auto ok_other_addr = evaluate_individual_start(
            ctx, req, target_d, false,
            make_described("D", 10ms, {on_j1939("CAN0", {node(0x11, 0x3333333333333333ULL | kArbitraryBit)})}));
        CHECK(ok_other_addr.ready());
    }

    //    (b) LIN slave-step warning multiplicity under --strict:
    //        Master M (min_slot 10ms) + Slave S1 (step 10ms) already have 1 warning.
    //        Healthy Slave D (5ms) -> 1 - 1 = 0 -> Ready.
    //        Unhealthy Slave D (10ms) -> D's own warning remains -> Rejected under strict.
    {
        NetworkDescription lin_master{"Lin1", NetworkUse::LinMaster, {}};
        lin_master.min_slot = 10ms;
        const std::vector<ActiveOccupant> occs = {
            ActiveOccupant{make_row("M", true), make_described("M", 5ms, {lin_master})},
            ActiveOccupant{make_row("S1", true),
                           make_described("S1", 10ms, {NetworkDescription{"Lin1", NetworkUse::LinSlave, {}}})},
        };
        IndividualStartContext ctx;
        ctx.vehicle_config = &vehicle;
        ctx.has_run = true;
        ctx.occupants = occs;
        ctx.strict = true;
        ctx.launcher_version = "0.15.0";

        const auto ok_fast = evaluate_individual_start(
            ctx, IndividualStartTarget{"D", &target_d}, target_d, false,
            make_described("D", 5ms, {NetworkDescription{"Lin1", NetworkUse::LinSlave, {}}}));
        CHECK(ok_fast.ready());

        const auto bad_slow = evaluate_individual_start(
            ctx, IndividualStartTarget{"D", &target_d}, target_d, false,
            make_described("D", 10ms, {NetworkDescription{"Lin1", NetworkUse::LinSlave, {}}}));
        CHECK(bad_slow.status == IndividualStartStatus::Rejected);
        CHECK(has_code(bad_slow.findings, "lin-slave-step-not-less-than-slot", Severity::Warning));
    }

    // 6. Pre-launch re-verification when Run state flips (scenario_running -> Rejected -> cleared -> Ready).
    {
        IndividualStartContext ctx;
        ctx.vehicle_config = &vehicle;
        ctx.has_run = true;
        ctx.scenario_running = true;
        ctx.launcher_version = "0.15.0";
        IndividualStartTarget req{"D", &target_d};
        req.explicit_assignments = {{"CAN0", "BusA"}};
        const ParticipantResult d_desc =
            make_described("D", 10ms, {NetworkDescription{"CAN0", NetworkUse::Raw, {}}});

        CHECK(has_code(evaluate_individual_start(ctx, req, target_d, false, d_desc).findings,
                       "scenario-running", Severity::Error));
        ctx.scenario_running = false;
        CHECK(evaluate_individual_start(ctx, req, target_d, false, d_desc).ready());
    }
}

TEST_CASE(peer_start_config_active_bridge_occupant_and_outside_run_eligibility)
{
    SimulationConfig vehicle;
    vehicle.networks = {make_bus("VehicleCAN", NetworkKind::Can, 1)};

    ParticipantConfig bridge_row = make_row("XlBridge", /*enabled=*/false);
    bridge_row.role = ParticipantRole::Bridge;
    bridge_row.required = false;
    bridge_row.command = {"./xl_bridge", "--network", "VehicleCAN", "--xl-target", "physical", "--xl-channel", "1"};
    vehicle.participants.push_back(bridge_row);

    const ParticipantConfig ecu_a = make_row("A", /*enabled=*/true);
    vehicle.participants.push_back(ecu_a);

    const ParticipantConfig ecu_d = make_row("D", /*enabled=*/false);
    vehicle.participants.push_back(ecu_d);

    const ParticipantResult a_desc =
        make_described("A", 10ms, {NetworkDescription{"VehicleCAN", NetworkUse::Raw, {}}});
    const ParticipantResult d_desc =
        make_described("D", 10ms, {NetworkDescription{"CAN0", NetworkUse::Raw, {}}});

    ParticipantConfig active_bridge_row = bridge_row;
    active_bridge_row.enabled = true;
    const ParticipantResult bridge_desc =
        make_described("XlBridge", std::nullopt, {NetworkDescription{"VehicleCAN", NetworkUse::Raw, {}}},
                       /*features=*/{}, /*with_control=*/false);

    // 1. Unstarted role: bridge row in vehicle_config only (not in occupants):
    //    both initial individual Start (empty occupants) and existing Run (occupants = {A}) allow D,
    //    while starting XlBridge itself remains rejected as ineligible-peer.
    {
        IndividualStartContext initial_ctx;
        initial_ctx.vehicle_config = &vehicle;
        initial_ctx.has_run = false;
        initial_ctx.launcher_version = "0.15.0";
        CHECK(check_individual_target_eligibility(initial_ctx, IndividualStartTarget{"D"}).ok());
        CHECK(evaluate_individual_start(initial_ctx, IndividualStartTarget{"D"}, ecu_d, true, d_desc).ready());
        CHECK(has_code(check_individual_target_eligibility(initial_ctx, IndividualStartTarget{"XlBridge"}).findings,
                       "ineligible-peer", Severity::Error));

        const std::vector<ActiveOccupant> only_a = {ActiveOccupant{ecu_a, a_desc}};
        IndividualStartContext run_ctx = initial_ctx;
        run_ctx.has_run = true;
        run_ctx.occupants = only_a;
        CHECK(check_individual_target_eligibility(run_ctx, IndividualStartTarget{"D"}).ok());
        CHECK(evaluate_individual_start(run_ctx, IndividualStartTarget{"D"}, ecu_d, true, d_desc).ready());
    }

    // 2. Active role: bridge in occupants with empty outside (--connect empty):
    //    rejected BEFORE describe (check_individual_target_eligibility) and on re-evaluation
    //    (evaluate_individual_start) with external-bus-connected.
    {
        const std::vector<ActiveOccupant> with_bridge = {
            ActiveOccupant{active_bridge_row, bridge_desc},
            ActiveOccupant{ecu_a, a_desc},
        };
        IndividualStartContext ctx;
        ctx.vehicle_config = &vehicle;
        ctx.has_run = true;
        ctx.occupants = with_bridge;
        ctx.launcher_version = "0.15.0";

        const TargetEligibility elig = check_individual_target_eligibility(ctx, IndividualStartTarget{"D"});
        CHECK(!elig.ok());
        CHECK(has_code(elig.findings, "external-bus-connected", Severity::Error));

        const IndividualStartEvaluation ev =
            evaluate_individual_start(ctx, IndividualStartTarget{"D"}, ecu_d, true, d_desc);
        CHECK(ev.status == IndividualStartStatus::Rejected);
        CHECK(has_code(ev.findings, "external-bus-connected", Severity::Error));

        // Even a non-described (describe: false) active bridge occupant is rejected cleanly.
        ParticipantConfig nodesc_bridge = active_bridge_row;
        nodesc_bridge.describe = false;
        ParticipantResult not_checked;
        not_checked.status = ParticipantStatus::NotChecked;
        const std::vector<ActiveOccupant> with_nodesc_bridge = {
            ActiveOccupant{nodesc_bridge, not_checked},
            ActiveOccupant{ecu_a, a_desc},
        };
        ctx.occupants = with_nodesc_bridge;
        CHECK(has_code(check_individual_target_eligibility(ctx, IndividualStartTarget{"D"}).findings,
                       "external-bus-connected", Severity::Error));
        CHECK(has_code(evaluate_individual_start(ctx, IndividualStartTarget{"D"}, ecu_d, true, d_desc).findings,
                       "external-bus-connected", Severity::Error));
    }

    // 3. Bridge starts after initial check -> re-evaluation rejects; after bridge is reaped
    //    (removed from occupants), D is allowed again.
    {
        const std::vector<ActiveOccupant> only_a = {ActiveOccupant{ecu_a, a_desc}};
        const std::vector<ActiveOccupant> with_bridge = {
            ActiveOccupant{active_bridge_row, bridge_desc},
            ActiveOccupant{ecu_a, a_desc},
        };
        IndividualStartContext ctx;
        ctx.vehicle_config = &vehicle;
        ctx.has_run = true;
        ctx.occupants = only_a;
        ctx.launcher_version = "0.15.0";
        CHECK(evaluate_individual_start(ctx, IndividualStartTarget{"D"}, ecu_d, true, d_desc).ready());

        ctx.occupants = with_bridge;
        CHECK(has_code(evaluate_individual_start(ctx, IndividualStartTarget{"D"}, ecu_d, true, d_desc).findings,
                       "external-bus-connected", Severity::Error));

        ctx.occupants = only_a;
        CHECK(evaluate_individual_start(ctx, IndividualStartTarget{"D"}, ecu_d, true, d_desc).ready());
    }

    // 4. Existing --connect (ctx.outside non-empty) rejection remains intact.
    {
        const std::vector<std::string> outside = {"VehicleCAN"};
        const std::vector<ActiveOccupant> only_a = {ActiveOccupant{ecu_a, a_desc}};
        IndividualStartContext ctx;
        ctx.vehicle_config = &vehicle;
        ctx.has_run = true;
        ctx.occupants = only_a;
        ctx.outside = outside;
        ctx.launcher_version = "0.15.0";

        const TargetEligibility elig = check_individual_target_eligibility(ctx, IndividualStartTarget{"D"});
        CHECK(!elig.ok());
        CHECK(has_code(elig.findings, "external-bus-connected", Severity::Error));
        CHECK(std::any_of(elig.findings.begin(), elig.findings.end(), [](const Finding& f) {
            return f.code == "external-bus-connected" && f.network == "VehicleCAN";
        }));
    }
}
